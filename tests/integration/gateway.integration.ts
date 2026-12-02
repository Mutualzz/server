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
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  SPACE_ID,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const READY_TIMEOUT_MS = 90_000;
const QUIET_PERIOD_MS = 1_000;

let server: TestServer;
let idleConnection: GatewayConnection;
const tokens = {} as Record<keyof typeof USER_IDS, string>;
const openConnections: GatewayConnection[] = [];

const usernames = Object.keys(USER_IDS) as (keyof typeof USER_IDS)[];

const login = async (username: keyof typeof USER_IDS) => {
  const { connection, ready } = await identify(
    server.gatewayUrl,
    tokens[username],
  );
  openConnections.push(connection);
  return { connection, ready };
};

const sendMessage = async (
  username: keyof typeof USER_IDS,
  channelId: string,
  content: string,
) => {
  const response = await server.request(
    "POST",
    `/channels/${channelId}/messages`,
    { token: tokens[username], body: { content } },
  );
  assert.equal(response.status, 201);
  return response.body.id as string;
};

const isMessage = (messageId: string) => (message: GatewayMessage) =>
  isEvent("MESSAGE_CREATE")(message) && String(message.d?.id) === messageId;

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  for (const username of usernames)
    tokens[username] = (await server.login(username)).body.token;
  idleConnection = await connectGateway(server.gatewayUrl);
});

after(async () => {
  await Promise.all(openConnections.map((connection) => connection.close()));
  await idleConnection?.close();
  await server?.stop();
});

describe("connecting", () => {
  test("a valid token gets READY with the member's spaces", async () => {
    const { connection, ready } = await login("member");

    assert.ok(connection.hello.d.heartbeatInterval > 0);
    assert.match(ready.d.sessionId, /^[0-9a-f-]{36}$/);

    const space = ready.d.spaces.find(
      (candidate: { id: string }) => String(candidate.id) === SPACE_ID,
    );
    assert.ok(space, "the member's space is in READY");

    const channelIds = space.channels.map((channel: { id: string }) =>
      String(channel.id),
    );
    assert.ok(channelIds.includes(OPEN_CHANNEL_ID));
    assert.ok(!channelIds.includes(HIDDEN_CHANNEL_ID));
  });

  test("a wrong token gets InvalidSession and is closed", async () => {
    const connection = await connectGateway(server.gatewayUrl);
    connection.send(GatewayOpcodes.Identify, { token: "not-a-real-token" });

    const invalid = await connection.waitFor(
      (message) => message.op === GatewayOpcodes.InvalidSession,
    );
    assert.equal(invalid.d, false);

    const { code } = await connection.closed;
    assert.equal(code, GatewayCloseCodes.AuthenticationFailed);
  });

  test("identifying twice within a minute closes the socket", async () => {
    const { connection } = await login("member");
    connection.send(GatewayOpcodes.Identify, { token: tokens.member });

    const { code } = await connection.closed;
    assert.equal(code, GatewayCloseCodes.RateLimit);
  });
});

describe("live messages", () => {
  test("members only get messages from channels they can see", async () => {
    const { connection: member } = await login("member");
    const { connection: admin } = await login("admin");

    const hiddenId = await sendMessage("owner", HIDDEN_CHANNEL_ID, "secret");
    await admin.waitFor(isMessage(hiddenId));

    const openId = await sendMessage("owner", OPEN_CHANNEL_ID, "hello all");
    await member.waitFor(isMessage(openId));
    await admin.waitFor(isMessage(openId));

    await delay(QUIET_PERIOD_MS);
    assert.ok(
      !member.unread.some(isMessage(hiddenId)),
      "the member got a message from a hidden channel",
    );
  });
});

describe("gateway requests", () => {
  test("a bookmark is answered with its nonce, for success and for errors", async () => {
    const { connection } = await login("member");
    const openId = await sendMessage("owner", OPEN_CHANNEL_ID, "keep this");
    const hiddenId = await sendMessage("owner", HIDDEN_CHANNEL_ID, "not yours");

    connection.send(GatewayOpcodes.BookmarkAdd, {
      nonce: "allowed",
      messageId: openId,
    });
    const allowed = await connection.waitFor(
      (message) =>
        isEvent("MESSAGE_BOOKMARK_ACK")(message) &&
        message.d?.nonce === "allowed",
    );
    assert.equal(allowed.d.ok, true);

    connection.send(GatewayOpcodes.BookmarkAdd, {
      nonce: "refused",
      messageId: hiddenId,
    });
    const refused = await connection.waitFor(
      (message) =>
        isEvent("MESSAGE_BOOKMARK_ACK")(message) &&
        message.d?.nonce === "refused",
    );
    assert.equal(refused.d.ok, false);

    const { rows } = await server.pool.query(
      `select "messageId"::text as "messageId" from message_bookmarks where "userId" = $1`,
      [USER_IDS.member],
    );
    assert.deepEqual(
      rows.map((row) => row.messageId),
      [openId],
    );
  });
});

describe("resuming", () => {
  test("a resumed session gets the messages it missed", async () => {
    const { connection: first, ready } = await login("member");
    await first.close();

    const missedId = await sendMessage("owner", OPEN_CHANNEL_ID, "while away");
    await delay(QUIET_PERIOD_MS);

    const second = await connectGateway(server.gatewayUrl);
    openConnections.push(second);
    second.send(GatewayOpcodes.Resume, {
      token: tokens.member,
      sessionId: ready.d.sessionId,
      seq: first.lastSequence(),
    });

    await second.waitFor(isMessage(missedId));
    const resumed = await second.waitFor(isEvent("RESUME"));
    assert.equal(resumed.d.sessionId, ready.d.sessionId);
  });
});

describe("idle sockets", () => {
  test(
    "a socket that never identifies is closed",
    { timeout: 150_000 },
    async () => {
      const { code } = await Promise.race([
        idleConnection.closed,
        delay(READY_TIMEOUT_MS + 30_000).then(() => ({ code: -1 })),
      ]);
      assert.equal(code, GatewayCloseCodes.InvalidConnection);
    },
  );
});
