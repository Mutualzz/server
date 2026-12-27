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

type RollupModule = typeof import("../../src/util/spaceInsightsRollup.ts");
type QueryModule = typeof import("../../src/util/spaceInsightsQuery.ts");

let server: TestServer;
let rollup: RollupModule;
let query: QueryModule;
let closeDatabase: () => Promise<void>;
const tokens = {} as Record<"owner" | "admin" | "member", string>;

const DAY_MS = 24 * 60 * 60 * 1000;
const VOICE_CHANNEL_ID = "2500";
const now = Date.now();
const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);
const yesterday = utcDay(now - DAY_MS);
const yesterdayAt = (hours: number, minutes = 0) =>
  new Date(`${yesterday}T00:00:00.000Z`).getTime() +
  hours * 60 * 60 * 1000 +
  minutes * 60 * 1000;

let nextId = 900_000;
const id = () => String(nextId++);

const insertMessage = (authorId: string, createdAt: number, type = 0) =>
  server.pool.query(
    `insert into messages (id, type, "channelId", "spaceId", "authorId", content, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, 'hi', $6, $6)`,
    [id(), type, OPEN_CHANNEL_ID, SPACE_ID, authorId, new Date(createdAt)],
  );

const insertEvent = (
  userId: string,
  type: number,
  createdAt: number,
  source: number | null = null,
  inviteCode: string | null = null,
) =>
  server.pool.query(
    `insert into space_member_events (id, "spaceId", "userId", type, source, "inviteCode", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [id(), SPACE_ID, userId, type, source, inviteCode, new Date(createdAt)],
  );

const insertVisit = (userId: string, day: string, channelsViewed = 1) =>
  server.pool.query(
    `insert into space_visits ("spaceId", "userId", day, "channelsViewed")
     values ($1, $2, $3, $4)
     on conflict ("spaceId", day, "userId") do update set "channelsViewed" = excluded."channelsViewed"`,
    [SPACE_ID, userId, day, channelsViewed],
  );

const insertVoiceSession = (
  userId: string,
  startedAt: number,
  endedAt: number,
) =>
  server.pool.query(
    `insert into space_voice_sessions (id, "spaceId", "channelId", "userId", "startedAt", "endedAt")
     values ($1, $2, $3, $4, $5, $6)`,
    [
      id(),
      SPACE_ID,
      VOICE_CHANNEL_ID,
      userId,
      new Date(startedAt),
      new Date(endedAt),
    ],
  );

const dailyRow = async (day: string) => {
  const { rows } = await server.pool.query(
    `select * from space_insights_daily where "spaceId" = $1 and day = $2`,
    [SPACE_ID, day],
  );
  return rows[0];
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  Object.assign(process.env, {
    DATABASE: server.env.DATABASE,
    REDIS_HOST: server.env.REDIS_HOST,
    REDIS_PORT: server.env.REDIS_PORT,
  });
  const database = await import("../../src/database/index.ts");
  await database.startDatabase();
  closeDatabase = () => database.pool.end();
  rollup = await import("../../src/util/spaceInsightsRollup.ts");
  query = await import("../../src/util/spaceInsightsQuery.ts");
  for (const username of ["owner", "admin", "member"] as const)
    tokens[username] = (await server.login(username)).body.token;

  await server.pool.query(
    `update space_members set "joinedAt" = now() - interval '10 days' where "spaceId" = $1`,
    [SPACE_ID],
  );
  await insertMessage(USER_IDS.admin, yesterdayAt(9));
  await insertMessage(USER_IDS.admin, yesterdayAt(10));
  await insertMessage(USER_IDS.member, yesterdayAt(11));
  await insertMessage(USER_IDS.owner, yesterdayAt(12));
  await insertMessage(USER_IDS.member, yesterdayAt(13), 6);
  await server.pool.query(
    `insert into user_settings ("userId", "shareSpaceInsights") values ($1, false)
     on conflict ("userId") do update set "shareSpaceInsights" = false`,
    [USER_IDS.owner],
  );
  await insertEvent(USER_IDS.member, 1, yesterdayAt(8), 1, "abc");
  await insertEvent(USER_IDS.admin, 1, yesterdayAt(8, 30), 3);
  await insertEvent(USER_IDS.outsider, 2, yesterdayAt(14));
  await insertVisit(USER_IDS.admin, yesterday, 3);
  await insertVisit(USER_IDS.member, yesterday, 1);
  await insertVoiceSession(
    USER_IDS.member,
    yesterdayAt(23, 30),
    yesterdayAt(24, 30),
  );
});

after(async () => {
  await closeDatabase?.();
  await server?.stop();
});

describe("space insights rollup", () => {
  test("a day is rolled up into totals for the space and its channels", async () => {
    await rollup.rollupDay(yesterday, true);

    const row = await dailyRow(yesterday);
    assert.equal(row.members, 3);
    assert.equal(row.joins, 2);
    assert.equal(row.leaves, 1);
    assert.equal(row.messages, 4, "system messages are not counted");
    assert.equal(row.communicators, 2, "opted-out authors are not counted");
    assert.equal(row.visitors, 2);
    assert.equal(row.voiceMinutes, 30, "only the part inside the day counts");
    assert.equal(row.voiceMembers, 1);

    const { rows: channels } = await server.pool.query(
      `select "channelId"::text as "channelId", messages, talkers, "voiceMinutes"
       from space_insights_channel_daily where "spaceId" = $1 and day = $2
       order by "channelId"`,
      [SPACE_ID, yesterday],
    );
    assert.deepEqual(
      channels.map((channel) => ({ ...channel })),
      [
        {
          channelId: OPEN_CHANNEL_ID,
          messages: 4,
          talkers: 2,
          voiceMinutes: 0,
        },
        {
          channelId: VOICE_CHANNEL_ID,
          messages: 0,
          talkers: 0,
          voiceMinutes: 30,
        },
      ],
    );

    await rollup.rollupDay(yesterday, true);
    assert.equal((await dailyRow(yesterday)).messages, 4, "re-running is safe");
  });

  test("missing days are rolled up newest first, a few per run", async () => {
    const days = await rollup.daysToRollUp(now);
    assert.equal(days.length, rollup.ROLLUP_DAYS_PER_RUN);
    assert.ok(!days.includes(yesterday), "already rolled up");
    assert.equal(days[0], utcDay(now - 2 * DAY_MS));

    const rolled = await rollup.runSpaceInsightsRollup(now);
    assert.equal(rolled, rollup.ROLLUP_DAYS_PER_RUN);
    const { rows } = await server.pool.query(
      `select count(*)::int as count from space_insights_rollup_days`,
    );
    assert.equal(rows[0].count, rollup.ROLLUP_DAYS_PER_RUN + 1);
  });

  test("yesterday is rolled up again once late voice sessions have ended", async () => {
    const settled =
      new Date(`${utcDay(now)}T00:00:00.000Z`).getTime() +
      rollup.ROLLUP_SETTLE_MS +
      1000;
    await server.pool.query(
      `update space_insights_rollup_days set "rolledUpAt" = $2 where day = $1`,
      [yesterday, new Date(settled - 2 * rollup.ROLLUP_SETTLE_MS)],
    );
    const days = await rollup.daysToRollUp(settled);
    assert.equal(days[0], utcDay(settled - DAY_MS));
  });

  test("new members count as activated and retained from their visits", async () => {
    const joinedAt = now - 20 * DAY_MS;
    await insertEvent(USER_IDS.leaver, 1, joinedAt, 1, "abc");
    await insertVisit(USER_IDS.leaver, utcDay(joinedAt), 2);
    await insertVisit(USER_IDS.leaver, utcDay(joinedAt + DAY_MS), 1);
    await insertVisit(USER_IDS.leaver, utcDay(joinedAt + 9 * DAY_MS), 1);

    const activation = await query.readActivation(
      SPACE_ID,
      utcDay(now - 29 * DAY_MS),
      now,
    );
    assert.equal(activation.newMembers, 3);
    assert.equal(activation.activated, 3);
    assert.equal(activation.firstWeekEligible, 1);
    assert.equal(activation.firstWeekRetained, 1);
    assert.equal(activation.firstMonthEligible, 0);
  });
});

describe("space insights REST", () => {
  test("only people with View Space Insights can read them", async () => {
    const forbidden = await server.request(
      "GET",
      `/spaces/${SPACE_ID}/insights`,
      { token: tokens.member },
    );
    assert.equal(forbidden.status, 403);

    const badRange = await server.request(
      "GET",
      `/spaces/${SPACE_ID}/insights?range=5`,
      { token: tokens.owner },
    );
    assert.equal(badRange.status, 400);
  });

  test("the range has one entry per day, ending with live numbers for today", async () => {
    const message = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: tokens.member, body: { content: "today" } },
    );
    assert.equal(message.status, 201, JSON.stringify(message.body));

    const response = await server.request(
      "GET",
      `/spaces/${SPACE_ID}/insights?range=7`,
      { token: tokens.admin },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const insights = response.body;
    assert.equal(insights.range, 7);
    assert.equal(insights.days.length, 7);
    assert.equal(insights.days.at(-1).day, utcDay(Date.now()));
    assert.equal(insights.days.at(-1).messages, 1);
    assert.equal(insights.days.at(-2).messages, 4);
    assert.equal(insights.summary.members, 3);
    assert.equal(insights.summary.messages, 5);
    assert.equal(insights.summary.joins, 2);
    assert.equal(insights.summary.communicators, 2);
    assert.deepEqual(insights.topInvites, [{ code: "abc", joins: 1 }]);
    assert.deepEqual(
      insights.joinSources
        .map((entry: { source: number }) => entry.source)
        .sort(),
      [1, 3],
    );
    assert.equal(insights.topChannels[0].channelId, OPEN_CHANNEL_ID);
    assert.equal(insights.topChannels[0].messages, 5);
    assert.equal(insights.trackingSince, yesterday);
  });
});
