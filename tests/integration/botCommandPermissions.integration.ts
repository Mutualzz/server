import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { permissionFlags } from "@mutualzz/bitfield";
import { ChannelType } from "@mutualzz/types";
import {
  ADMIN_ROLE_ID,
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const MANAGER_ROLE_ID = "1002";
const THREAD_ID = "2002";

let server: TestServer;
let ownerToken: string;
let adminToken: string;
let memberToken: string;
let botId: string;
let pingId: string;
let banId: string;

const base = () => `/spaces/${SPACE_ID}/bots/${botId}`;

const save = (
  commandId: string | null,
  permissions: object[],
  token = ownerToken,
) =>
  server.request(
    "PUT",
    commandId
      ? `${base()}/commands/${commandId}/permissions`
      : `${base()}/permissions`,
    { token, body: { permissions } },
  );

const saveOk = async (commandId: string | null, permissions: object[]) => {
  const saved = await save(commandId, permissions);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
};

const usable = async (token: string, channelId = OPEN_CHANNEL_ID) => {
  const listed = await server.request(
    "GET",
    `/channels/${channelId}/commands`,
    { token },
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return listed.body.commands
    .map((command: { name: string }) => command.name)
    .sort();
};

const everyone = { type: 0, targetId: SPACE_ID };
const member = { type: 1, targetId: USER_IDS.member };
const allChannels = { type: 2, targetId: SPACE_ID };
const openChannel = { type: 2, targetId: OPEN_CHANNEL_ID };

before(async () => {
  server = await startTestServer();
  await seed(server);
  const {
    ViewChannel,
    SendMessages,
    SendMessagesInThreads,
    UseApplicationCommands,
    ReadMessageHistory,
    ManageSpace,
    BanMembers,
  } = permissionFlags;
  await server.pool.query(`update roles set allow = $1 where id = $2`, [
    ViewChannel |
      SendMessages |
      SendMessagesInThreads |
      UseApplicationCommands |
      ReadMessageHistory,
    SPACE_ID,
  ]);
  await server.pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position)
     values ($1, $2, 'Manager', $3, 0, 2)`,
    [MANAGER_ROLE_ID, SPACE_ID, ManageSpace],
  );
  await server.pool.query(
    `insert into channels (id, type, "spaceId", "parentId", position, name)
     values ($1, $2, $3, $4, 0, 'thread')`,
    [THREAD_ID, ChannelType.PublicThread, SPACE_ID, OPEN_CHANNEL_ID],
  );

  [ownerToken, adminToken, memberToken] = await Promise.all(
    (["owner", "admin", "member"] as const).map(
      async (name) => (await server.login(name)).body.token as string,
    ),
  );

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.ok(added.status < 300, JSON.stringify(added.body));

  const registered = await server.request(
    "PUT",
    `/applications/${botId}/commands`,
    {
      headers: { authorization: `Bot ${created.body.token}` },
      body: [
        { name: "ping", description: "Ping" },
        {
          name: "ban",
          description: "Ban",
          defaultPermissions: BanMembers.toString(),
        },
      ],
    },
  );
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const idOf = (name: string) =>
    registered.body.find((command: { name: string }) => command.name === name)
      .id;
  pingId = idOf("ping");
  banId = idOf("ban");
});

after(async () => {
  await server?.stop();
});

describe("command permissions of a space", () => {
  test("rules decide who sees and runs a command, and where", async () => {
    assert.deepEqual(await usable(memberToken), ["ping"]);

    await saveOk(pingId, [{ ...everyone, allow: false }]);
    assert.deepEqual(await usable(memberToken), []);
    assert.deepEqual(await usable(ownerToken), ["ban", "ping"]);
    assert.deepEqual(await usable(adminToken), ["ban", "ping"]);
    const refused = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions`,
      { token: memberToken, body: { commandId: pingId, options: [] } },
    );
    assert.equal(refused.status, 404, JSON.stringify(refused.body));

    await saveOk(pingId, []);
    await saveOk(banId, [{ ...member, allow: true }]);
    assert.deepEqual(await usable(memberToken), ["ban", "ping"]);

    await saveOk(null, [{ ...openChannel, allow: false }]);
    assert.deepEqual(await usable(memberToken), []);
    assert.deepEqual(await usable(memberToken, THREAD_ID), []);

    await saveOk(null, [
      { ...allChannels, allow: false },
      { ...openChannel, allow: true },
    ]);
    assert.deepEqual(await usable(memberToken, THREAD_ID), ["ban", "ping"]);
  });

  test("the saved rules can be read and skip deleted targets", async () => {
    await saveOk(null, []);
    await saveOk(banId, []);
    await saveOk(pingId, [
      { type: 0, targetId: ADMIN_ROLE_ID, allow: true },
      { type: 2, targetId: HIDDEN_CHANNEL_ID, allow: false },
    ]);
    await server.pool.query(`delete from channels where id = $1`, [
      HIDDEN_CHANNEL_ID,
    ]);

    const loaded = await server.request("GET", `${base()}/commands`, {
      token: ownerToken,
    });
    assert.equal(loaded.body.commands.length, 2);
    assert.deepEqual(loaded.body.permissions, [
      {
        commandId: pingId,
        permissions: [{ type: 0, targetId: ADMIN_ROLE_ID, allow: true }],
      },
    ]);
  });

  test("wrong rules are refused", async () => {
    for (const permissions of [
      [{ type: 0, targetId: "999", allow: true }],
      [{ type: 1, targetId: "999", allow: true }],
      [{ type: 2, targetId: THREAD_ID, allow: true }],
      [{ type: 3, targetId: SPACE_ID, allow: true }],
      [
        { ...everyone, allow: true },
        { ...everyone, allow: false },
      ],
    ])
      assert.equal((await save(pingId, permissions)).status, 400);
    assert.equal((await save("999", [])).status, 404);
  });

  test("changing rules needs Manage Space and the command's own permissions", async () => {
    assert.equal((await save(pingId, [], memberToken)).status, 403);
    const hidden = await server.request("GET", `${base()}/commands`, {
      token: memberToken,
    });
    assert.equal(hidden.status, 403);

    const given = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/members/${USER_IDS.member}/roles/${MANAGER_ROLE_ID}`,
      { token: ownerToken },
    );
    assert.ok(given.status < 300, JSON.stringify(given.body));

    assert.equal((await save(pingId, [], memberToken)).status, 200);
    const escalated = await save(
      banId,
      [{ ...member, allow: true }],
      memberToken,
    );
    assert.equal(escalated.status, 403);
    assert.deepEqual(await usable(memberToken), ["ping"]);
  });

  test("the rules go when the bot leaves", async () => {
    await saveOk(pingId, [{ ...everyone, allow: false }]);
    await server.pool.query(
      `delete from space_members where "spaceId" = $1 and "userId" = $2`,
      [SPACE_ID, botId],
    );
    const left = await server.pool.query(
      `select count(*)::int as count from application_command_permissions`,
    );
    assert.equal(left.rows[0].count, 0);
  });
});
