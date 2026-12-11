import {
  permissionFlags,
  roleFlags,
  spaceFlags,
  userFlags,
} from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  OPEN_CHANNEL_ID,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const UPLOAD_LIMIT_BYTES = 200_000;
const PARTNERED_SPACE_ID = "1500";
const PARTNERED_CHANNEL_ID = "2500";

let server: TestServer;
const tokens = {} as Record<keyof typeof USER_IDS, string>;

const fileOf = (bytes: number) =>
  new Blob([new Uint8Array(bytes)], { type: "image/png" });

const upload = async (
  username: keyof typeof USER_IDS,
  path: string,
  bytes: number,
) => {
  const form = new FormData();
  form.append("content", "with a file");
  form.append("attachments", fileOf(bytes), "picture.png");
  const response = await fetch(`${server.restUrl}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens[username]}` },
    body: form,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const quota = async (username: keyof typeof USER_IDS, channelId?: string) =>
  (
    await server.request(
      "GET",
      `/@me/upload-quota${channelId ? `?channelId=${channelId}` : ""}`,
      { token: tokens[username] },
    )
  ).body;

before(async () => {
  server = await startTestServer({ uploadLimitBytes: UPLOAD_LIMIT_BYTES });
  await seed(server);
  const { ViewChannel, SendMessages, ReadMessageHistory, AttachFiles } =
    permissionFlags;
  await server.pool.query(`update users set flags = $1 where id = $2`, [
    userFlags.Staff,
    USER_IDS.admin,
  ]);
  await server.pool.query(
    `insert into spaces (id, name, "ownerId", flags) values ($1, 'Partnered space', $2, $3)`,
    [PARTNERED_SPACE_ID, USER_IDS.owner, spaceFlags.Partnered],
  );
  await server.pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position) values ($1, $1, '@everyone', $2, $3, 0)`,
    [
      PARTNERED_SPACE_ID,
      ViewChannel | SendMessages | ReadMessageHistory | AttachFiles,
      roleFlags.Everyone,
    ],
  );
  await server.pool.query(
    `insert into space_members ("spaceId", "userId") values ($1, $2), ($1, $3)`,
    [PARTNERED_SPACE_ID, USER_IDS.owner, USER_IDS.member],
  );
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name) values ($1, 0, $2, 0, 'partnered')`,
    [PARTNERED_CHANNEL_ID, PARTNERED_SPACE_ID],
  );
  await server.pool.query(`update roles set allow = allow | $2 where id = $1`, [
    "1000",
    AttachFiles,
  ]);
  for (const username of Object.keys(USER_IDS) as (keyof typeof USER_IDS)[])
    tokens[username] = (await server.login(username)).body.token;
});

after(() => server?.stop());

describe("daily upload limit", () => {
  test("an upload over the limit is refused before anything is stored", async () => {
    const response = await upload(
      "member",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      UPLOAD_LIMIT_BYTES + 1_000,
    );
    assert.equal(response.status, 413);
    assert.equal(response.body.code, "UPLOAD_LIMIT");
    assert.equal(response.body.quota.limit, UPLOAD_LIMIT_BYTES);
    assert.equal((await quota("member")).used, 0);
  });

  test("a failed upload gives its space back", async () => {
    const response = await upload(
      "member",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      50_000,
    );
    assert.notEqual(response.status, 413);
    assert.ok(response.status >= 400, "storage is unreachable in tests");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await quota("member")).used, 0);
  });

  test("posts count too", async () => {
    const response = await upload(
      "member",
      "/posts",
      UPLOAD_LIMIT_BYTES + 1_000,
    );
    assert.equal(response.status, 413);
  });

  test("staff are not limited", async () => {
    const response = await upload(
      "admin",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      UPLOAD_LIMIT_BYTES + 1_000,
    );
    assert.notEqual(response.status, 413);
    assert.equal((await quota("admin")).exempt, true);
  });

  test("uploads inside a Partnered space are not limited", async () => {
    const response = await upload(
      "member",
      `/channels/${PARTNERED_CHANNEL_ID}/messages`,
      UPLOAD_LIMIT_BYTES + 1_000,
    );
    assert.notEqual(response.status, 413);
    assert.equal((await quota("member", PARTNERED_CHANNEL_ID)).exempt, true);
    assert.equal((await quota("member", OPEN_CHANNEL_ID)).exempt, false);
  });

  test("the quota resets at the next midnight UTC", async () => {
    const { resetsAt, remaining, limit } = await quota("member");
    const reset = new Date(resetsAt);
    assert.equal(reset.getUTCHours(), 0);
    assert.equal(reset.getUTCMinutes(), 0);
    assert.ok(reset.getTime() > Date.now());
    assert.ok(reset.getTime() - Date.now() <= 24 * 60 * 60 * 1000);
    assert.equal(remaining, limit);
  });

  test("staff see a user's uploads for today", async () => {
    const member = await server.request(
      "GET",
      `/staff/users/${USER_IDS.member}`,
      { token: tokens.admin },
    );
    assert.equal(member.status, 200);
    assert.equal(member.body.uploadQuota.limit, UPLOAD_LIMIT_BYTES);
    assert.equal(member.body.uploadQuota.exempt, false);
    assert.equal(typeof member.body.uploadQuota.used, "number");

    const staff = await server.request(
      "GET",
      `/staff/users/${USER_IDS.admin}`,
      {
        token: tokens.admin,
      },
    );
    assert.equal(staff.body.uploadQuota.exempt, true);
  });
});
