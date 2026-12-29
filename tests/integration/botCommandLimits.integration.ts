import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { permissionFlags } from "@mutualzz/bitfield";
import {
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botHeaders: Record<string, string>;

const register = async (commands: object[]) => {
  const saved = await server.request("PUT", `/applications/${botId}/commands`, {
    headers: botHeaders,
    body: commands,
  });
  return saved;
};

const run = (
  commandId: string,
  token = ownerToken,
  channelId = OPEN_CHANNEL_ID,
) =>
  server.request("POST", `/channels/${channelId}/interactions`, {
    token,
    body: { commandId, options: [] },
  });

const listed = async (channelId: string) => {
  const { body } = await server.request(
    "GET",
    `/channels/${channelId}/commands`,
    { token: ownerToken },
  );
  return body.commands.map((command: { name: string }) => command.name);
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  await server.pool.query(`update roles set allow = allow | $1 where id = $2`, [
    permissionFlags.UseApplicationCommands,
    SPACE_ID,
  ]);
  await server.pool.query(
    `update users set "ageVerifiedAt" = now() where id = $1`,
    [USER_IDS.owner],
  );
  await server.pool.query(
    `insert into user_settings ("userId", "nsfwEnabled") values ($1, true)
     on conflict ("userId") do update set "nsfwEnabled" = true`,
    [USER_IDS.owner],
  );
  await server.pool.query(`update channels set nsfw = true where id = $1`, [
    HIDDEN_CHANNEL_ID,
  ]);
  await server.pool.query(
    `delete from channel_role_overwrites where "channelId" = $1`,
    [HIDDEN_CHANNEL_ID],
  );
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
  botHeaders = { authorization: `Bot ${created.body.token}` };
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.ok(added.status < 300, JSON.stringify(added.body));
});

after(async () => {
  await server?.stop();
});

describe("command limits", () => {
  test("limits are saved, updated and checked", async () => {
    const plain = { name: "ping", description: "Ping" };
    for (const limit of [
      { cooldown: -1 },
      { cooldown: 86401 },
      { nsfw: "yes" },
    ])
      assert.equal((await register([{ ...plain, ...limit }])).status, 400);

    const read = async (commands: object[]) => {
      const { body } = await register(commands);
      return [body[0].nsfw, body[0].confirm, body[0].cooldown];
    };
    assert.deepEqual(await read([plain]), [false, false, 0]);
    assert.deepEqual(
      await read([{ ...plain, nsfw: true, confirm: true, cooldown: 60 }]),
      [true, true, 60],
    );
    assert.deepEqual(await read([{ type: 1, name: "Info", confirm: true }]), [
      false,
      true,
      0,
    ]);
  });

  test("NSFW commands only work in NSFW channels", async () => {
    const { body } = await register([
      { name: "ping", description: "Ping" },
      { name: "spicy", description: "Spicy", nsfw: true },
    ]);
    const spicy = body.find(
      (command: { name: string }) => command.name === "spicy",
    );
    assert.deepEqual(await listed(OPEN_CHANNEL_ID), ["ping"]);
    assert.deepEqual(await listed(HIDDEN_CHANNEL_ID), ["ping", "spicy"]);
    assert.equal((await run(spicy.id)).status, 404);
    const used = await run(spicy.id, ownerToken, HIDDEN_CHANNEL_ID);
    assert.equal(used.status, 201, JSON.stringify(used.body));
  });

  test("a cooldown counts per person and starts when the command is used", async () => {
    const { body } = await register([
      {
        name: "daily",
        description: "Coins",
        cooldown: 60,
        options: [
          { type: 0, name: "note", description: "A note", minLength: 5 },
        ],
      },
    ]);
    const [{ id }] = body;

    const invalid = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions`,
      {
        token: ownerToken,
        body: { commandId: id, options: [{ name: "note", value: "abc" }] },
      },
    );
    assert.equal(invalid.status, 400);

    assert.equal((await run(id)).status, 201);
    const tooSoon = await run(id);
    assert.equal(tooSoon.status, 429);
    const [{ path, message }] = tooSoon.body.errors;
    assert.equal(path, "commandCooldown");
    assert.ok(Number(message) > 0 && Number(message) <= 60);
    assert.equal((await run(id, memberToken)).status, 201);
  });

  test("slowmode doesn't use up the cooldown", async () => {
    const { body } = await register([
      { name: "slow", description: "Slow", cooldown: 60 },
      { name: "first", description: "First" },
    ]);
    const idOf = (name: string) =>
      body.find((command: { name: string }) => command.name === name).id;
    await server.request("PATCH", `/channels/${OPEN_CHANNEL_ID}`, {
      token: ownerToken,
      body: { rateLimitPerUser: 5 },
    });

    assert.equal((await run(idOf("first"), memberToken)).status, 201);
    const blocked = await run(idOf("slow"), memberToken);
    assert.equal(blocked.body.errors[0].path, "retryAfter");
    const again = await run(idOf("slow"), memberToken);
    assert.equal(again.body.errors[0].path, "retryAfter");
  });
});
