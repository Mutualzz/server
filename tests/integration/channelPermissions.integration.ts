import { permissionFlags } from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const CATEGORY_ID = "2100";
const MANAGER_ROLE_ID = "1002";
const { ManageRoles, SendMessages, ViewChannel } = permissionFlags;
const view = ViewChannel.toString();

type Username = "owner" | "member" | "leaver" | "builder" | "planner";

const EXTRA_MEMBERS = [
  {
    username: "builder",
    userId: "11",
    roleId: "1003",
    allow: permissionFlags.ManageChannels | ManageRoles,
  },
  {
    username: "planner",
    userId: "12",
    roleId: "1004",
    allow: permissionFlags.ManageChannels,
  },
] as const;

let server: TestServer;
const tokens = {} as Record<Username, string>;

interface TestOverwrite {
  id: string;
  type: "role" | "member";
  allow?: string;
  deny?: string;
}

const save = (
  channelId: string,
  overwrites: TestOverwrite[],
  username: Username = "owner",
) =>
  server.request("PUT", `/channels/${channelId}/permissions`, {
    token: tokens[username],
    body: { overwrites },
  });

const canOpen = async (username: Username) =>
  (
    await server.request("GET", `/channels/${OPEN_CHANNEL_ID}`, {
      token: tokens[username],
    })
  ).status === 200;

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 2, $2, 0, 'category')`,
    [CATEGORY_ID, SPACE_ID],
  );
  await server.pool.query(`update channels set "parentId" = $1 where id = $2`, [
    CATEGORY_ID,
    OPEN_CHANNEL_ID,
  ]);
  await server.pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position)
     values ($1, $2, 'Manager', $3, 0, 1)`,
    [MANAGER_ROLE_ID, SPACE_ID, ManageRoles],
  );
  await server.pool.query(
    `insert into space_members ("spaceId", "userId") values ($1, $2)`,
    [SPACE_ID, USER_IDS.leaver],
  );
  await server.pool.query(
    `insert into space_member_roles ("spaceId", "userId", "roleId")
     values ($1, $2, $3)`,
    [SPACE_ID, USER_IDS.leaver, MANAGER_ROLE_ID],
  );
  for (const { username, userId, roleId, allow } of EXTRA_MEMBERS) {
    await server.pool.query(
      `insert into users (id, username, email, "accentColor", "defaultAvatar", "dateOfBirth", hash)
       select $1, $2, $3, "accentColor", "defaultAvatar", "dateOfBirth", hash
       from users where id = $4`,
      [userId, username, `${username}@example.com`, USER_IDS.member],
    );
    await server.pool.query(
      `insert into roles (id, "spaceId", name, allow, flags, position)
       values ($1, $2, $3, $4, 0, 1)`,
      [roleId, SPACE_ID, username, allow],
    );
    await server.pool.query(
      `insert into space_members ("spaceId", "userId") values ($1, $2)`,
      [SPACE_ID, userId],
    );
    await server.pool.query(
      `insert into space_member_roles ("spaceId", "userId", "roleId")
       values ($1, $2, $3)`,
      [SPACE_ID, userId, roleId],
    );
  }
  for (const username of [
    "owner",
    "member",
    "leaver",
    "builder",
    "planner",
  ] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("saving all channel permissions at once", () => {
  test("a synced channel follows its category", async () => {
    assert.equal(await canOpen("member"), true);
    const saved = await save(CATEGORY_ID, [
      { id: SPACE_ID, type: "role", deny: view },
    ]);
    assert.equal(saved.status, 200);
    assert.equal(await canOpen("member"), false);
  });

  test("a channel's own permissions win until it is synced", async () => {
    const saved = await save(OPEN_CHANNEL_ID, [
      { id: USER_IDS.member, type: "member", allow: view },
    ]);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.overwrites.length, 1);
    assert.equal(await canOpen("member"), true);

    const synced = await save(OPEN_CHANNEL_ID, []);
    assert.equal(synced.status, 200);
    assert.deepEqual(synced.body.overwrites, []);
    assert.equal(await canOpen("member"), false);
    await save(CATEGORY_ID, []);
  });

  test("a manager can make a channel private and keep access", async () => {
    const saved = await save(
      OPEN_CHANNEL_ID,
      [
        { id: SPACE_ID, type: "role", deny: view },
        { id: USER_IDS.leaver, type: "member", allow: view },
      ],
      "leaver",
    );
    assert.equal(saved.status, 200);
    assert.equal(await canOpen("leaver"), true);
    assert.equal(await canOpen("member"), false);
    await save(OPEN_CHANNEL_ID, []);
  });

  test("one refused change saves nothing", async () => {
    const saved = await save(
      OPEN_CHANNEL_ID,
      [
        { id: SPACE_ID, type: "role", deny: SendMessages.toString() },
        {
          id: USER_IDS.leaver,
          type: "member",
          allow: permissionFlags.ManageChannels.toString(),
        },
      ],
      "leaver",
    );
    assert.equal(saved.status, 403);
    const { rows } = await server.pool.query(
      `select 1 from channel_role_overwrites where "channelId" = $1`,
      [OPEN_CHANNEL_ID],
    );
    assert.equal(rows.length, 0);
  });

  test("a manager can't touch their own role, members need Manage Roles", async () => {
    const ownRole = await save(
      OPEN_CHANNEL_ID,
      [{ id: MANAGER_ROLE_ID, type: "role", allow: view }],
      "leaver",
    );
    assert.equal(ownRole.status, 403);
    assert.equal((await save(OPEN_CHANNEL_ID, [], "member")).status, 403);
  });

  test("a channel can be created private", async () => {
    const create = (username: Username, body = {}) =>
      server.request("POST", "/channels", {
        token: tokens[username],
        body: {
          name: "secret",
          type: "0",
          spaceId: SPACE_ID,
          private: "true",
          ...body,
        },
      });
    const statusFor = async (username: Username, id: string) =>
      (
        await server.request("GET", `/channels/${id}`, {
          token: tokens[username],
        })
      ).status;

    const byOwner = await create("owner");
    assert.equal(byOwner.status, 201);
    assert.equal(byOwner.body.overwrites.length, 1);
    assert.equal(await statusFor("member", byOwner.body.id), 403);

    const open = await create("owner", { private: "false" });
    assert.equal(open.status, 201);
    assert.deepEqual(open.body.overwrites, []);
    assert.equal(await statusFor("member", open.body.id), 200);

    assert.equal((await create("member")).status, 403);

    const category = await create("owner", { type: "2" });
    assert.equal(category.status, 201);
    const child = await create("owner", {
      private: "false",
      parentId: category.body.id,
    });
    assert.equal(await statusFor("member", child.body.id), 403);

    const byBuilder = await create("builder");
    assert.equal(byBuilder.status, 201);
    assert.equal(byBuilder.body.overwrites.length, 2);
    assert.equal(await statusFor("builder", byBuilder.body.id), 200);
    assert.equal(await statusFor("member", byBuilder.body.id), 403);

    assert.equal((await create("planner")).status, 403);
    assert.equal((await create("planner", { private: "false" })).status, 201);
  });

  test("bad targets are refused", async () => {
    const unknownRole = await save(OPEN_CHANNEL_ID, [
      { id: "999", type: "role", allow: view },
    ]);
    assert.equal(unknownRole.status, 404);
    const badBits = await save(OPEN_CHANNEL_ID, [
      { id: SPACE_ID, type: "role", allow: "abc" },
    ]);
    assert.equal(badBits.status, 400);
  });
});
