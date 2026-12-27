import { db } from "@mutualzz/database";
import { MessageType, SpaceMemberEventType } from "@mutualzz/types";
import { type SQL, sql } from "drizzle-orm";
import { DAY_MS, utcDay } from "./spaceInsightsTime";

export type DailyMetricsRow = {
  spaceId: string;
  members: number;
  joins: number;
  leaves: number;
  kicks: number;
  bans: number;
  messages: number;
  communicators: number;
  visitors: number;
  voiceMinutes: number;
  voiceMembers: number;
};

export type ChannelMetricsRow = {
  spaceId: string;
  channelId: string;
  messages: number;
  talkers: number;
  voiceMinutes: number;
};

export interface MetricsWindow {
  day: string;
  start: Date;
  end: Date;
}

export const dayWindow = (day: string): MetricsWindow => {
  const start = new Date(`${day}T00:00:00.000Z`);
  return { day, start, end: new Date(start.getTime() + DAY_MS) };
};

export const todayWindow = (now: number = Date.now()): MetricsWindow => {
  const day = utcDay(now);
  return { day, start: new Date(`${day}T00:00:00.000Z`), end: new Date(now) };
};

const memberMessage = sql`m.type in (${MessageType.Default}, ${MessageType.Reply})`;
const sharesInsights = sql`coalesce(us."shareSpaceInsights", true)`;

const spaceFilter = (column: SQL, spaceId?: string) =>
  spaceId ? sql`and ${column} = ${BigInt(spaceId)}` : sql``;

const voiceMinutesInWindow = (window: MetricsWindow) =>
  sql`sum(extract(epoch from least(v."endedAt", ${window.end.toISOString()}::timestamptz) - greatest(v."startedAt", ${window.start.toISOString()}::timestamptz)))`;

export const dailyMetricsSelect = (window: MetricsWindow, spaceId?: string) => {
  const start = sql`${window.start.toISOString()}::timestamptz`;
  const end = sql`${window.end.toISOString()}::timestamptz`;
  return sql`
    with members as (
      select "spaceId", count(*)::int as members
      from space_members
      where "joinedAt" < ${end} ${spaceFilter(sql`"spaceId"`, spaceId)}
      group by "spaceId"
    ),
    events as (
      select "spaceId",
        count(*) filter (where type = ${SpaceMemberEventType.Join})::int as joins,
        count(*) filter (where type = ${SpaceMemberEventType.Leave})::int as leaves,
        count(*) filter (where type = ${SpaceMemberEventType.Kick})::int as kicks,
        count(*) filter (where type = ${SpaceMemberEventType.Ban})::int as bans
      from space_member_events
      where "createdAt" >= ${start} and "createdAt" < ${end} ${spaceFilter(sql`"spaceId"`, spaceId)}
      group by "spaceId"
    ),
    messages as (
      select m."spaceId",
        count(*)::int as messages,
        count(distinct m."authorId") filter (where ${sharesInsights})::int as communicators
      from messages m
      left join user_settings us on us."userId" = m."authorId"
      where m."spaceId" is not null and ${memberMessage}
        and m."createdAt" >= ${start} and m."createdAt" < ${end}
        ${spaceFilter(sql`m."spaceId"`, spaceId)}
      group by m."spaceId"
    ),
    visits as (
      select "spaceId", count(*)::int as visitors
      from space_visits
      where day = ${window.day}::date ${spaceFilter(sql`"spaceId"`, spaceId)}
      group by "spaceId"
    ),
    voice as (
      select v."spaceId",
        coalesce(round(${voiceMinutesInWindow(window)} / 60), 0)::int as "voiceMinutes",
        count(distinct v."userId")::int as "voiceMembers"
      from space_voice_sessions v
      where v."endedAt" > ${start} and v."startedAt" < ${end}
        ${spaceFilter(sql`v."spaceId"`, spaceId)}
      group by v."spaceId"
    )
    select s.id::text as "spaceId",
      coalesce(members.members, 0) as members,
      coalesce(events.joins, 0) as joins,
      coalesce(events.leaves, 0) as leaves,
      coalesce(events.kicks, 0) as kicks,
      coalesce(events.bans, 0) as bans,
      coalesce(messages.messages, 0) as messages,
      coalesce(messages.communicators, 0) as communicators,
      coalesce(visits.visitors, 0) as visitors,
      coalesce(voice."voiceMinutes", 0) as "voiceMinutes",
      coalesce(voice."voiceMembers", 0) as "voiceMembers"
    from spaces s
    left join members on members."spaceId" = s.id
    left join events on events."spaceId" = s.id
    left join messages on messages."spaceId" = s.id
    left join visits on visits."spaceId" = s.id
    left join voice on voice."spaceId" = s.id
    where true ${spaceFilter(sql`s.id`, spaceId)}
  `;
};

export const channelMetricsSelect = (
  window: MetricsWindow,
  spaceId?: string,
) => {
  const start = sql`${window.start.toISOString()}::timestamptz`;
  const end = sql`${window.end.toISOString()}::timestamptz`;
  return sql`
    with channel_messages as (
      select m."spaceId", m."channelId",
        count(*)::int as messages,
        count(distinct m."authorId") filter (where ${sharesInsights})::int as talkers
      from messages m
      left join user_settings us on us."userId" = m."authorId"
      where m."spaceId" is not null and ${memberMessage}
        and m."createdAt" >= ${start} and m."createdAt" < ${end}
        ${spaceFilter(sql`m."spaceId"`, spaceId)}
      group by m."spaceId", m."channelId"
    ),
    channel_voice as (
      select v."spaceId", v."channelId",
        coalesce(round(${voiceMinutesInWindow(window)} / 60), 0)::int as "voiceMinutes"
      from space_voice_sessions v
      where v."endedAt" > ${start} and v."startedAt" < ${end}
        ${spaceFilter(sql`v."spaceId"`, spaceId)}
      group by v."spaceId", v."channelId"
    )
    select coalesce(cm."spaceId", cv."spaceId")::text as "spaceId",
      coalesce(cm."channelId", cv."channelId")::text as "channelId",
      coalesce(cm.messages, 0) as messages,
      coalesce(cm.talkers, 0) as talkers,
      coalesce(cv."voiceMinutes", 0) as "voiceMinutes"
    from channel_messages cm
    full outer join channel_voice cv
      on cv."spaceId" = cm."spaceId" and cv."channelId" = cm."channelId"
  `;
};

export const readDailyMetrics = async (
  window: MetricsWindow,
  spaceId: string,
) => {
  const result = await db.execute<DailyMetricsRow>(
    dailyMetricsSelect(window, spaceId),
  );
  return result.rows[0] ?? null;
};

export const readChannelMetrics = async (
  window: MetricsWindow,
  spaceId: string,
) => {
  const result = await db.execute<ChannelMetricsRow>(
    channelMetricsSelect(window, spaceId),
  );
  return result.rows;
};
