import { GatewayCloseCodes, GatewayOpcodes } from "@mutualzz/types";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import {
  connectGateway,
  type GatewayConnection,
  type GatewayMessage,
  identify,
  isEvent,
} from "./gatewayClient.ts";
import {
  OPEN_CHANNEL_ID,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const QUIET_PERIOD_MS = 1_000;

let server: TestServer;
const tokens = {} as Record<keyof typeof USER_IDS, string>;
const openConnections: GatewayConnection[] = [];

const sendMessage = async (content: string) => {
  const response = await server.request(
    "POST",
    `/channels/${OPEN_CHANNEL_ID}/messages`,
    { token: tokens.owner, body: { content } },
  );
  assert.equal(response.status, 201);
  return response.body.id as string;
};

const isMessage = (messageId: string) => (message: GatewayMessage) =>
  isEvent("MESSAGE_CREATE")(message) && String(message.d?.id) === messageId;

const resumeOn = async (
  url: string,
  sessionId: string,
  seq: number,
): Promise<GatewayConnection> => {
  const connection = await connectGateway(url);
  openConnections.push(connection);
  connection.send(GatewayOpcodes.Resume, {
    token: tokens.member,
    sessionId,
    seq,
  });
  return connection;
};

before(async () => {
  server = await startTestServer({ secondGateway: true });
  await seed(server);
  for (const username of Object.keys(USER_IDS) as (keyof typeof USER_IDS)[])
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await Promise.all(openConnections.map((connection) => connection.close()));
  await server?.stop();
});

describe("two gateway processes", () => {
  test("a message reaches people on both processes", async () => {
    const first = await identify(server.gatewayUrl, tokens.member);
    const second = await identify(server.secondGatewayUrl, tokens.admin);
    openConnections.push(first.connection, second.connection);

    const messageId = await sendMessage("hello both");
    await first.connection.waitFor(isMessage(messageId));
    await second.connection.waitFor(isMessage(messageId));
  });

  test("a session resumes on the other process with what it missed", async () => {
    const { connection: original, ready } = await identify(
      server.gatewayUrl,
      tokens.member,
    );
    await original.close();

    const missedId = await sendMessage("while moving");
    await delay(QUIET_PERIOD_MS);

    const moved = await resumeOn(
      server.secondGatewayUrl,
      ready.d.sessionId,
      original.lastSequence(),
    );
    await moved.waitFor(isMessage(missedId));
    await moved.waitFor(isEvent("RESUME"));

    const afterId = await sendMessage("after moving");
    await moved.waitFor(isMessage(afterId));
  });

  test("the old process lets go when the session moves while still open", async () => {
    const { connection: original, ready } = await identify(
      server.gatewayUrl,
      tokens.member,
    );
    openConnections.push(original);

    const moved = await resumeOn(
      server.secondGatewayUrl,
      ready.d.sessionId,
      original.lastSequence(),
    );
    await moved.waitFor(isEvent("RESUME"));

    const { code } = await original.closed;
    assert.equal(code, GatewayCloseCodes.SessionTimedOut);

    const afterId = await sendMessage("only once");
    await moved.waitFor(isMessage(afterId));
    await delay(QUIET_PERIOD_MS);
    assert.ok(
      !moved.unread.some(isMessage(afterId)),
      "the moved session got the same message twice",
    );
  });

  test("a moved session can move back", async () => {
    const { connection: original, ready } = await identify(
      server.gatewayUrl,
      tokens.member,
    );
    await original.close();

    const away = await resumeOn(
      server.secondGatewayUrl,
      ready.d.sessionId,
      original.lastSequence(),
    );
    await away.waitFor(isEvent("RESUME"));
    await away.close();

    const missedId = await sendMessage("coming back");
    await delay(QUIET_PERIOD_MS);

    const back = await resumeOn(
      server.gatewayUrl,
      ready.d.sessionId,
      away.lastSequence(),
    );
    await back.waitFor(isMessage(missedId));
    await back.waitFor(isEvent("RESUME"));
  });

  test("someone else's session can't be taken over", async () => {
    const { connection: victim, ready } = await identify(
      server.gatewayUrl,
      tokens.member,
    );
    openConnections.push(victim);

    const attacker = await connectGateway(server.secondGatewayUrl);
    openConnections.push(attacker);
    attacker.send(GatewayOpcodes.Resume, {
      token: tokens.outsider,
      sessionId: ready.d.sessionId,
      seq: 0,
    });

    const { code } = await attacker.closed;
    assert.equal(code, GatewayCloseCodes.InvalidSession);

    const stillHereId = await sendMessage("still connected");
    await victim.waitFor(isMessage(stillHereId));
  });
});
