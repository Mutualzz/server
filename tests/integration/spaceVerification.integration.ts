import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import Redis from "ioredis";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const VERIFIED_FLAG = 1n << 1n;
const PLAIN_ROLE_ID = "1002";

let server: TestServer;
let redis: Redis;
const tokens = {} as Record<
  "owner" | "admin" | "member" | "outsider" | "leaver",
  string
>;

const updateSpace = (body: Record<string, unknown>) =>
  server.request("PATCH", `/spaces/${SPACE_ID}`, {
    token: tokens.owner,
    body,
  });

const sendMessage = (username: keyof typeof tokens) =>
  server.request("POST", `/channels/${OPEN_CHANNEL_ID}/messages`, {
    token: tokens[username],
    body: { content: "hello" },
  });

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60 * 1000).toISOString();

const setUser = async (
  userId: string,
  { verified, createdAt }: { verified: boolean; createdAt: string },
) => {
  await server.pool.query(
    `update users set flags = $2, "createdAt" = $3 where id = $1`,
    [userId, verified ? VERIFIED_FLAG.toString() : "0", createdAt],
  );
  await redis.del(`authUser:${userId}`, `user:${userId}`);
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });

  await server.pool.query(
    `insert into space_members ("spaceId", "userId", "joinedAt")
     values ($1, $2, $4), ($1, $3, $4)`,
    [SPACE_ID, USER_IDS.outsider, USER_IDS.leaver, minutesAgo(60)],
  );
  await server.pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position)
     values ($1, $2, 'Plain', 0, 0, 2)`,
    [PLAIN_ROLE_ID, SPACE_ID],
  );

  for (const username of [
    "owner",
    "admin",
    "member",
    "outsider",
    "leaver",
  ] as const)
    tokens[username] = (await server.login(username)).body.token;

  await setUser(USER_IDS.member, { verified: true, createdAt: minutesAgo(60) });
  await setUser(USER_IDS.outsider, {
    verified: true,
    createdAt: minutesAgo(1),
  });
  await setUser(USER_IDS.leaver, {
    verified: false,
    createdAt: minutesAgo(60),
  });
  await setUser(USER_IDS.admin, { verified: false, createdAt: minutesAgo(1) });
});

after(async () => {
  redis?.disconnect();
  await server?.stop();
});

describe("space verification level", () => {
  test("refuses levels out of range and saves valid ones", async () => {
    assert.equal((await updateSpace({ verificationLevel: 4 })).status, 400);
    assert.equal(
      (await updateSpace({ defaultNotificationLevel: 2 })).status,
      400,
    );

    const updated = await updateSpace({
      verificationLevel: 0,
      defaultNotificationLevel: 0,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.verificationLevel, 0);
    assert.equal(updated.body.defaultNotificationLevel, 0);
  });

  test("verified email blocks unverified members but keeps reading", async () => {
    assert.equal((await updateSpace({ verificationLevel: 1 })).status, 200);

    assert.equal((await sendMessage("leaver")).status, 403);
    const history = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: tokens.leaver },
    );
    assert.equal(history.status, 200);

    assert.equal((await sendMessage("member")).status, 201);
    assert.equal((await sendMessage("outsider")).status, 201);
    assert.equal((await sendMessage("admin")).status, 201);
  });

  test("account age blocks accounts newer than 5 minutes", async () => {
    assert.equal((await updateSpace({ verificationLevel: 2 })).status, 200);

    assert.equal((await sendMessage("outsider")).status, 403);
    assert.equal((await sendMessage("member")).status, 201);
  });

  test("member age blocks members newer than 10 minutes unless they have a role", async () => {
    assert.equal((await updateSpace({ verificationLevel: 3 })).status, 200);

    assert.equal((await sendMessage("member")).status, 403);
    assert.equal((await sendMessage("admin")).status, 201);

    const roleAdded = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/members/${USER_IDS.member}/roles/${PLAIN_ROLE_ID}`,
      { token: tokens.owner },
    );
    assert.ok(roleAdded.status < 300);
    assert.equal((await sendMessage("member")).status, 201);
  });

  test("turning it off lets everyone send again", async () => {
    assert.equal((await updateSpace({ verificationLevel: 0 })).status, 200);
    assert.equal((await sendMessage("leaver")).status, 201);
    assert.equal((await sendMessage("outsider")).status, 201);
  });
});
