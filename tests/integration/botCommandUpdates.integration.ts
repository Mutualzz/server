import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { permissionFlags } from "@mutualzz/bitfield";
import { type GatewayConnection, identify, isEvent } from "./gatewayClient.ts";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
} from "./testServer.ts";

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botToken: string;
let member: GatewayConnection;

const isUpdate = isEvent("SPACE_COMMANDS_UPDATE");

const register = async (names: string[], spaceId?: string) => {
  const saved = await server.request(
    "PUT",
    `/applications/${botId}${spaceId ? `/spaces/${spaceId}` : ""}/commands`,
    {
      headers: { authorization: `Bot ${botToken}` },
      body: names.map((name) => ({ name, description: `Runs ${name}` })),
    },
  );
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body as { id: string }[];
};

const expectUpdate = async () => {
  const { d } = await member.waitFor(isUpdate);
  assert.deepEqual(d, { spaceId: SPACE_ID, applicationId: botId });
};

const expectNoUpdate = () =>
  assert.rejects(member.waitFor(isUpdate, 1000), /Timed out/);

const listNames = async () => {
  const listed = await server.request(
    "GET",
    `/channels/${OPEN_CHANNEL_ID}/commands`,
    { token: memberToken },
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return listed.body.commands
    .map((command: { name: string }) => command.name)
    .sort();
};

const addBot = async () => {
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  await server.pool.query(`update roles set allow = allow | $1 where id = $2`, [
    permissionFlags.UseApplicationCommands,
    SPACE_ID,
  ]);
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  botToken = created.body.token;
  member = (await identify(server.gatewayUrl, memberToken)).connection;
});

after(async () => {
  await member?.close();
  await server?.stop();
});

describe("the app hears when a space's commands change", () => {
  test("only spaces the bot is in are told", async () => {
    await register(["ping"]);
    await expectNoUpdate();
  });

  test("adding the bot", async () => {
    await addBot();
    await expectUpdate();
    assert.deepEqual(await listNames(), ["ping"]);
  });

  test("changing commands for every space or one space", async () => {
    await register(["ping", "roll"]);
    await expectUpdate();
    assert.deepEqual(await listNames(), ["ping", "roll"]);

    await register(["secret"], SPACE_ID);
    await expectUpdate();
    assert.deepEqual(await listNames(), ["ping", "roll", "secret"]);

    await register([], SPACE_ID);
    await expectUpdate();
    assert.deepEqual(await listNames(), ["ping", "roll"]);
  });

  test("registering the same commands again stays quiet", async () => {
    await register(["roll", "ping"]);
    await expectNoUpdate();
  });

  test("changing who can use a command", async () => {
    const saved = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/bots/${botId}/permissions`,
      { token: ownerToken, body: { permissions: [] } },
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    await expectUpdate();
  });

  test("kicking the bot and deleting it", async () => {
    const kicked = await server.request(
      "POST",
      `/spaces/${SPACE_ID}/members/${botId}/kick`,
      { token: ownerToken },
    );
    assert.equal(kicked.status, 200, JSON.stringify(kicked.body));
    await expectUpdate();
    assert.deepEqual(await listNames(), []);

    await addBot();
    await expectUpdate();
    const deleted = await server.request("DELETE", `/applications/${botId}`, {
      token: ownerToken,
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    await expectUpdate();
    assert.deepEqual(await listNames(), []);
  });
});
