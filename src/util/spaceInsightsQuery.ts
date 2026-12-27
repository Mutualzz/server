import { db } from "@mutualzz/database";
import {
  type APISpaceInsights,
  type APISpaceInsightsActivation,
  type APISpaceInsightsChannel,
  type APISpaceInsightsDay,
  type APISpaceInsightsSummary,
  MessageType,
  type SpaceInsightsRange,
  type SpaceJoinSource,
  SpaceMemberEventType,
} from "@mutualzz/types";
import { sql } from "drizzle-orm";
import { redis } from "./Redis";
import {
  readChannelMetrics,
  readDailyMetrics,
  todayWindow,
} from "./spaceInsightsMetrics";
import { DAY_MS, utcDay } from "./spaceInsightsTime";

export const SPACE_INSIGHTS_CACHE_SECONDS = 300;
export const TOP_CHANNEL_COUNT = 10;
export const TOP_INVITE_COUNT = 5;
export const ACTIVATION_CHANNEL_VIEWS = 3;

const insightsCacheKey = (spaceId: string, range: SpaceInsightsRange) =>
  `insights:space:${spaceId}:${range}`;

const SUMMED_KEYS = [
  "joins",
  "leaves",
  "kicks",
  "bans",
  "messages",
  "voiceMinutes",
] as const;

const emptyDay = (day: string): APISpaceInsightsDay => ({
  day,
  members: 0,
  joins: 0,
  leaves: 0,
  kicks: 0,
  bans: 0,
  messages: 0,
  communicators: 0,
  visitors: 0,
  voiceMinutes: 0,
  voiceMembers: 0,
});

const toNumber = (value: unknown) => Number(value ?? 0);

const readRolledDays = async (spaceId: string, from: string, to: string) => {
  const result = await db.execute<Record<string, unknown>>(sql`
    select day::text as day, members, joins, leaves, kicks, bans, messages,
      communicators, visitors, "voiceMinutes", "voiceMembers"
    from space_insights_daily
    where "spaceId" = ${BigInt(spaceId)} and day >= ${from}::date and day <= ${to}::date
  `);
  return new Map(
    result.rows.map((row) => [
      String(row.day),
      {
        day: String(row.day),
        members: toNumber(row.members),
        joins: toNumber(row.joins),
        leaves: toNumber(row.leaves),
        kicks: toNumber(row.kicks),
        bans: toNumber(row.bans),
        messages: toNumber(row.messages),
        communicators: toNumber(row.communicators),
        visitors: toNumber(row.visitors),
        voiceMinutes: toNumber(row.voiceMinutes),
        voiceMembers: toNumber(row.voiceMembers),
      } satisfies APISpaceInsightsDay,
    ]),
  );
};

const readDistinctPeople = async (spaceId: string, from: string) => {
  const start = `${from}T00:00:00.000Z`;
  const result = await db.execute<Record<string, unknown>>(sql`
    select
      (select count(distinct m."authorId")
        from messages m
        left join user_settings us on us."userId" = m."authorId"
        where m."spaceId" = ${BigInt(spaceId)}
          and m.type in (${MessageType.Default}, ${MessageType.Reply})
          and m."createdAt" >= ${start}::timestamptz
          and coalesce(us."shareSpaceInsights", true))::int as communicators,
      (select count(distinct "userId") from space_visits
        where "spaceId" = ${BigInt(spaceId)} and day >= ${from}::date)::int as visitors,
      (select count(distinct "userId") from space_voice_sessions
        where "spaceId" = ${BigInt(spaceId)} and "endedAt" > ${start}::timestamptz)::int as "voiceMembers"
  `);
  const row = result.rows[0] ?? {};
  return {
    communicators: toNumber(row.communicators),
    visitors: toNumber(row.visitors),
    voiceMembers: toNumber(row.voiceMembers),
  };
};

const readJoinSources = async (spaceId: string, from: string) => {
  const result = await db.execute<Record<string, unknown>>(sql`
    select source, count(*)::int as joins from space_member_events
    where "spaceId" = ${BigInt(spaceId)} and type = ${SpaceMemberEventType.Join}
      and source is not null and "createdAt" >= ${`${from}T00:00:00.000Z`}::timestamptz
    group by source order by joins desc
  `);
  return result.rows.map((row) => ({
    source: toNumber(row.source) as SpaceJoinSource,
    joins: toNumber(row.joins),
  }));
};

const readTopInvites = async (spaceId: string, from: string) => {
  const result = await db.execute<Record<string, unknown>>(sql`
    select "inviteCode" as code, count(*)::int as joins from space_member_events
    where "spaceId" = ${BigInt(spaceId)} and type = ${SpaceMemberEventType.Join}
      and "inviteCode" is not null and "createdAt" >= ${`${from}T00:00:00.000Z`}::timestamptz
    group by "inviteCode" order by joins desc, code limit ${TOP_INVITE_COUNT}
  `);
  return result.rows.map((row) => ({
    code: String(row.code),
    joins: toNumber(row.joins),
  }));
};

const readTopChannels = async (
  spaceId: string,
  from: string,
  to: string,
  today: Awaited<ReturnType<typeof readChannelMetrics>>,
) => {
  const result = await db.execute<Record<string, unknown>>(sql`
    select "channelId"::text as "channelId", sum(messages)::int as messages,
      max(talkers)::int as talkers, sum("voiceMinutes")::int as "voiceMinutes"
    from space_insights_channel_daily
    where "spaceId" = ${BigInt(spaceId)} and day >= ${from}::date and day <= ${to}::date
    group by "channelId"
  `);
  const channels = new Map<string, APISpaceInsightsChannel>();
  for (const row of result.rows)
    channels.set(String(row.channelId), {
      channelId: String(row.channelId),
      messages: toNumber(row.messages),
      talkers: toNumber(row.talkers),
      voiceMinutes: toNumber(row.voiceMinutes),
    });
  for (const row of today) {
    const existing = channels.get(row.channelId);
    channels.set(row.channelId, {
      channelId: row.channelId,
      messages: (existing?.messages ?? 0) + toNumber(row.messages),
      talkers: Math.max(existing?.talkers ?? 0, toNumber(row.talkers)),
      voiceMinutes: (existing?.voiceMinutes ?? 0) + toNumber(row.voiceMinutes),
    });
  }
  const talkers = await db.execute<Record<string, unknown>>(sql`
    select m."channelId"::text as "channelId", count(distinct m."authorId")::int as talkers
    from messages m
    left join user_settings us on us."userId" = m."authorId"
    where m."spaceId" = ${BigInt(spaceId)}
      and m.type in (${MessageType.Default}, ${MessageType.Reply})
      and m."createdAt" >= ${`${from}T00:00:00.000Z`}::timestamptz
      and coalesce(us."shareSpaceInsights", true)
    group by m."channelId"
  `);
  for (const row of talkers.rows) {
    const existing = channels.get(String(row.channelId));
    if (existing) existing.talkers = toNumber(row.talkers);
  }
  return [...channels.values()]
    .filter((channel) => channel.messages > 0 || channel.voiceMinutes > 0)
    .sort(
      (first, second) =>
        second.messages - first.messages ||
        second.voiceMinutes - first.voiceMinutes,
    )
    .slice(0, TOP_CHANNEL_COUNT);
};

export const readActivation = async (
  spaceId: string,
  from: string,
  now: number = Date.now(),
): Promise<APISpaceInsightsActivation> => {
  const result = await db.execute<Record<string, unknown>>(sql`
    with cohort as (
      select e."userId", min(e."createdAt") as "joinedAt"
      from space_member_events e
      left join user_settings us on us."userId" = e."userId"
      where e."spaceId" = ${BigInt(spaceId)} and e.type = ${SpaceMemberEventType.Join}
        and e."createdAt" >= ${`${from}T00:00:00.000Z`}::timestamptz
        and coalesce(us."shareSpaceInsights", true)
      group by e."userId"
    ),
    scored as (
      select c."userId", c."joinedAt",
        (exists (
          select 1 from messages m
          where m."spaceId" = ${BigInt(spaceId)} and m."authorId" = c."userId"
            and m.type in (${MessageType.Default}, ${MessageType.Reply})
            and m."createdAt" >= c."joinedAt"
            and m."createdAt" < c."joinedAt" + interval '7 days'
        ) or coalesce((
          select sum(v."channelsViewed") from space_visits v
          where v."spaceId" = ${BigInt(spaceId)} and v."userId" = c."userId"
            and v.day >= c."joinedAt"::date
            and v.day < c."joinedAt"::date + 7
        ), 0) >= ${ACTIVATION_CHANNEL_VIEWS}) as activated,
        exists (
          select 1 from space_visits v
          where v."spaceId" = ${BigInt(spaceId)} and v."userId" = c."userId"
            and v.day >= c."joinedAt"::date + 7 and v.day < c."joinedAt"::date + 14
        ) as "firstWeekRetained",
        exists (
          select 1 from space_visits v
          where v."spaceId" = ${BigInt(spaceId)} and v."userId" = c."userId"
            and v.day >= c."joinedAt"::date + 28 and v.day < c."joinedAt"::date + 35
        ) as "firstMonthRetained"
      from cohort c
    )
    select
      count(*)::int as "newMembers",
      count(*) filter (where activated)::int as activated,
      count(*) filter (where "joinedAt" <= ${new Date(now - 14 * DAY_MS).toISOString()}::timestamptz)::int as "firstWeekEligible",
      count(*) filter (where "joinedAt" <= ${new Date(now - 14 * DAY_MS).toISOString()}::timestamptz and "firstWeekRetained")::int as "firstWeekRetained",
      count(*) filter (where "joinedAt" <= ${new Date(now - 35 * DAY_MS).toISOString()}::timestamptz)::int as "firstMonthEligible",
      count(*) filter (where "joinedAt" <= ${new Date(now - 35 * DAY_MS).toISOString()}::timestamptz and "firstMonthRetained")::int as "firstMonthRetained"
    from scored
  `);
  const row = result.rows[0] ?? {};
  return {
    newMembers: toNumber(row.newMembers),
    activated: toNumber(row.activated),
    firstWeekEligible: toNumber(row.firstWeekEligible),
    firstWeekRetained: toNumber(row.firstWeekRetained),
    firstMonthEligible: toNumber(row.firstMonthEligible),
    firstMonthRetained: toNumber(row.firstMonthRetained),
  };
};

const readOnboarding = async (spaceId: string) => {
  const result = await db.execute<Record<string, unknown>>(sql`
    select r."optionId"::text as "optionId", count(distinct r."userId")::int as members
    from space_member_onboarding_responses r
    join space_members sm on sm."spaceId" = r."spaceId" and sm."userId" = r."userId"
    where r."spaceId" = ${BigInt(spaceId)}
    group by r."optionId" order by members desc
  `);
  const respondents = await db.execute<Record<string, unknown>>(sql`
    select count(distinct r."userId")::int as respondents
    from space_member_onboarding_responses r
    join space_members sm on sm."spaceId" = r."spaceId" and sm."userId" = r."userId"
    where r."spaceId" = ${BigInt(spaceId)}
  `);
  return {
    respondents: toNumber(respondents.rows[0]?.respondents),
    options: result.rows.map((row) => ({
      optionId: String(row.optionId),
      members: toNumber(row.members),
    })),
  };
};

const readTrackingSince = async () => {
  const result = await db.execute<{ day: string | null }>(sql`
    select min(day)::text as day from space_insights_rollup_days where complete
  `);
  return result.rows[0]?.day ?? null;
};

export const buildSpaceInsights = async (
  spaceId: string,
  range: SpaceInsightsRange,
  now: number = Date.now(),
): Promise<APISpaceInsights> => {
  const today = todayWindow(now);
  const from = utcDay(now - (range - 1) * DAY_MS);
  const yesterday = utcDay(now - DAY_MS);

  const [
    rolled,
    todayMetrics,
    todayChannels,
    distinct,
    joinSources,
    topInvites,
    activation,
    onboarding,
    trackingSince,
  ] = await Promise.all([
    readRolledDays(spaceId, from, yesterday),
    readDailyMetrics(today, spaceId),
    readChannelMetrics(today, spaceId),
    readDistinctPeople(spaceId, from),
    readJoinSources(spaceId, from),
    readTopInvites(spaceId, from),
    readActivation(spaceId, from, now),
    readOnboarding(spaceId),
    readTrackingSince(),
  ]);

  const days: APISpaceInsightsDay[] = [];
  for (let offset = range - 1; offset >= 1; offset--) {
    const day = utcDay(now - offset * DAY_MS);
    days.push(rolled.get(day) ?? emptyDay(day));
  }
  days.push({
    ...emptyDay(today.day),
    ...(todayMetrics
      ? Object.fromEntries(
          Object.entries(todayMetrics)
            .filter(([key]) => key !== "spaceId")
            .map(([key, value]) => [key, toNumber(value)]),
        )
      : {}),
    day: today.day,
  });

  const summary: APISpaceInsightsSummary = {
    members: days[days.length - 1].members,
    joins: 0,
    leaves: 0,
    kicks: 0,
    bans: 0,
    messages: 0,
    voiceMinutes: 0,
    ...distinct,
  };
  for (const day of days)
    for (const key of SUMMED_KEYS) summary[key] += day[key];

  const topChannels = await readTopChannels(
    spaceId,
    from,
    yesterday,
    todayChannels,
  );

  return {
    spaceId,
    range,
    from,
    to: today.day,
    trackingSince,
    summary,
    days,
    joinSources,
    topInvites,
    topChannels,
    activation,
    onboarding,
  };
};

export const getSpaceInsights = async (
  spaceId: string,
  range: SpaceInsightsRange,
) => {
  const key = insightsCacheKey(spaceId, range);
  const cached = await redis.get(key).catch(() => null);
  if (cached) return JSON.parse(cached) as APISpaceInsights;
  const insights = await buildSpaceInsights(spaceId, range);
  await redis
    .set(key, JSON.stringify(insights), "EX", SPACE_INSIGHTS_CACHE_SECONDS)
    .catch(() => null);
  return insights;
};
