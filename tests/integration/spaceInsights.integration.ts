import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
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
const tokens = {} as Record<
  "owner" | "admin" | "member" | "outsider" | "leaver",
  string
>;

const INVITE_CODE = "insights1";
const JOIN = 1;
const LEAVE = 2;
const KICK = 3;
const BAN = 4;
const SOURCE_INVITE = 1;

const call = (
  method: string,
  path: string,
  username: keyof typeof tokens,
  body?: object,
) => server.request(method, path, { token: tokens[username], body });

const join = (username: "outsider" | "leaver") =>
  call("PUT", `/spaces/${SPACE_ID}/members`, username, {
    code: INVITE_CODE,
    channelId: OPEN_CHANNEL_ID,
  });

const readMessages = (username: keyof typeof tokens, channelId: string) =>
  call("GET", `/channels/${channelId}/messages`, username);

const waitFor = async <Value>(
  check: () => Promise<Value | null>,
): Promise<Value | null> => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = await check();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
};

const memberEvents = async (userId: string) => {
  const { rows } = await server.pool.query(
    `select type, source, "inviteCode" from space_member_events
     where "spaceId" = $1 and "userId" = $2 order by id`,
    [SPACE_ID, userId],
  );
  return rows.map((row) => ({
    type: Number(row.type),
    source: row.source == null ? null : Number(row.source),
    inviteCode: row.inviteCode as string | null,
  }));
};

const waitForEvents = (userId: string, count: number) =>
  waitFor(async () => {
    const events = await memberEvents(userId);
    return events.length >= count ? events : null;
  });

const visit = async (userId: string) => {
  const { rows } = await server.pool.query(
    `select "channelsViewed" from space_visits where "spaceId" = $1 and "userId" = $2`,
    [SPACE_ID, userId],
  );
  return rows[0] ? Number(rows[0].channelsViewed) : null;
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into invites (code, type, "spaceId", "channelId", "inviterId")
     values ($1, 0, $2, $3, $4)`,
    [INVITE_CODE, SPACE_ID, OPEN_CHANNEL_ID, USER_IDS.owner],
  );
  for (const username of [
    "owner",
    "admin",
    "member",
    "outsider",
    "leaver",
  ] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space insights data", () => {
  test("joins keep their invite and leaving is recorded", async () => {
    assert.equal((await join("outsider")).status, 201);
    assert.equal(
      (await call("DELETE", `/spaces/${SPACE_ID}/members/@me`, "outsider"))
        .status,
      200,
    );

    assert.deepEqual(await waitForEvents(USER_IDS.outsider, 2), [
      { type: JOIN, source: SOURCE_INVITE, inviteCode: INVITE_CODE },
      { type: LEAVE, source: null, inviteCode: null },
    ]);
  });

  test("kicks and bans are recorded as their own kind of leave", async () => {
    assert.equal((await join("leaver")).status, 201);
    assert.equal(
      (
        await call(
          "POST",
          `/spaces/${SPACE_ID}/members/${USER_IDS.leaver}/kick`,
          "owner",
        )
      ).status,
      200,
    );
    const leaverEvents = await waitForEvents(USER_IDS.leaver, 2);
    assert.deepEqual(
      leaverEvents?.map((event) => event.type),
      [JOIN, KICK],
    );

    assert.equal((await join("outsider")).status, 201);
    const banned = await call(
      "PUT",
      `/spaces/${SPACE_ID}/members/${USER_IDS.outsider}/ban`,
      "owner",
      { reason: "Spam", deleteMessageTimeframe: 0 },
    );
    assert.equal(banned.status, 200, JSON.stringify(banned.body));
    const outsiderEvents = await waitForEvents(USER_IDS.outsider, 4);
    assert.deepEqual(
      outsiderEvents?.map((event) => event.type),
      [JOIN, LEAVE, JOIN, BAN],
    );
  });

  test("opening channels counts one visit a day with each channel once", async () => {
    assert.equal((await readMessages("admin", OPEN_CHANNEL_ID)).status, 200);
    assert.equal((await readMessages("admin", OPEN_CHANNEL_ID)).status, 200);
    assert.equal((await readMessages("admin", HIDDEN_CHANNEL_ID)).status, 200);

    assert.equal(
      await waitFor(async () => {
        const channelsViewed = await visit(USER_IDS.admin);
        return channelsViewed === 2 ? channelsViewed : null;
      }),
      2,
    );

    assert.equal((await readMessages("member", HIDDEN_CHANNEL_ID)).status, 403);
    assert.equal((await readMessages("member", OPEN_CHANNEL_ID)).status, 200);
    assert.equal(await waitFor(async () => visit(USER_IDS.member)), 1);
  });

  test("members who opt out are not counted as visitors", async () => {
    const updated = await call("PATCH", "/@me/settings", "owner", {
      shareSpaceInsights: false,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.shareSpaceInsights, false);

    assert.equal((await readMessages("owner", OPEN_CHANNEL_ID)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await visit(USER_IDS.owner), null);
  });
});
