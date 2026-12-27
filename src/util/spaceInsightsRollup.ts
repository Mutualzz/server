import {
  db,
  spaceInsightsChannelDailyTable,
  spaceInsightsDailyTable,
  spaceInsightsRollupDaysTable,
} from "@mutualzz/database";
import { SPACE_INSIGHTS_RETENTION_DAYS } from "@mutualzz/types";
import { lt, sql } from "drizzle-orm";
import {
  channelMetricsSelect,
  dailyMetricsSelect,
  dayWindow,
} from "./spaceInsightsMetrics";
import { DAY_MS, utcDay } from "./spaceInsightsTime";

export const ROLLUP_DAYS_PER_RUN = 7;
export const ROLLUP_SETTLE_MS = 6 * 60 * 60 * 1000;

export const rollupDay = async (day: string, complete: boolean) => {
  const window = dayWindow(day);
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      insert into ${spaceInsightsDailyTable}
        ("spaceId", day, members, joins, leaves, kicks, bans, messages,
         communicators, visitors, "voiceMinutes", "voiceMembers")
      select metrics."spaceId"::bigint, ${day}::date, metrics.members,
        metrics.joins, metrics.leaves, metrics.kicks, metrics.bans,
        metrics.messages, metrics.communicators, metrics.visitors,
        metrics."voiceMinutes", metrics."voiceMembers"
      from (${dailyMetricsSelect(window)}) metrics
      on conflict ("spaceId", day) do update set
        members = excluded.members,
        joins = excluded.joins,
        leaves = excluded.leaves,
        kicks = excluded.kicks,
        bans = excluded.bans,
        messages = excluded.messages,
        communicators = excluded.communicators,
        visitors = excluded.visitors,
        "voiceMinutes" = excluded."voiceMinutes",
        "voiceMembers" = excluded."voiceMembers"
    `);
    await tx.execute(sql`
      delete from ${spaceInsightsChannelDailyTable} where day = ${day}::date
    `);
    await tx.execute(sql`
      insert into ${spaceInsightsChannelDailyTable}
        ("spaceId", "channelId", day, messages, talkers, "voiceMinutes")
      select metrics."spaceId"::bigint, metrics."channelId"::bigint,
        ${day}::date, metrics.messages, metrics.talkers, metrics."voiceMinutes"
      from (${channelMetricsSelect(window)}) metrics
      where metrics."spaceId" in (select id::text from spaces)
    `);
    await tx
      .insert(spaceInsightsRollupDaysTable)
      .values({ day, complete, rolledUpAt: new Date() })
      .onConflictDoUpdate({
        target: spaceInsightsRollupDaysTable.day,
        set: { complete, rolledUpAt: new Date() },
      });
  });
};

export const trackingStartDay = async () => {
  const result = await db.execute<{ first: string | null }>(sql`
    select least(
      (select min("createdAt") from space_member_events),
      (select min("startedAt") from space_voice_sessions),
      (select min(day)::timestamptz from space_visits)
    )::text as first
  `);
  const first = result.rows[0]?.first;
  return first ? utcDay(new Date(first)) : null;
};

export const daysToRollUp = async (now: number = Date.now()) => {
  const yesterday = utcDay(now - DAY_MS);
  const oldest = utcDay(now - SPACE_INSIGHTS_RETENTION_DAYS * DAY_MS);
  const missing = await db.execute<{ day: string }>(sql`
    select series.day::date::text as day
    from generate_series(${oldest}::date, ${yesterday}::date, interval '1 day') as series(day)
    left join ${spaceInsightsRollupDaysTable} rolled on rolled.day = series.day::date
    where rolled.day is null
    order by series.day desc
    limit ${ROLLUP_DAYS_PER_RUN}
  `);
  const days = missing.rows.map((row) => row.day);

  const settledAt =
    new Date(`${yesterday}T00:00:00.000Z`).getTime() +
    DAY_MS +
    ROLLUP_SETTLE_MS;
  if (!days.includes(yesterday) && now >= settledAt) {
    const stale = await db.execute<{ day: string }>(sql`
      select day::text as day from ${spaceInsightsRollupDaysTable}
      where day = ${yesterday}::date
        and "rolledUpAt" < ${new Date(settledAt).toISOString()}::timestamptz
    `);
    if (stale.rows.length > 0) days.unshift(yesterday);
  }
  return days;
};

export const runSpaceInsightsRollup = async (now: number = Date.now()) => {
  const days = await daysToRollUp(now);
  if (days.length === 0) return 0;
  const trackingStart = await trackingStartDay();
  for (const day of days)
    await rollupDay(day, trackingStart !== null && day > trackingStart);
  return days.length;
};

export const deleteExpiredSpaceInsightRollups = async (
  now: number = Date.now(),
) => {
  const cutoff = utcDay(now - SPACE_INSIGHTS_RETENTION_DAYS * DAY_MS);
  const [daily, channels, rolled] = await Promise.all([
    db
      .delete(spaceInsightsDailyTable)
      .where(lt(spaceInsightsDailyTable.day, cutoff))
      .returning({ day: spaceInsightsDailyTable.day }),
    db
      .delete(spaceInsightsChannelDailyTable)
      .where(lt(spaceInsightsChannelDailyTable.day, cutoff))
      .returning({ day: spaceInsightsChannelDailyTable.day }),
    db
      .delete(spaceInsightsRollupDaysTable)
      .where(lt(spaceInsightsRollupDaysTable.day, cutoff))
      .returning({ day: spaceInsightsRollupDaysTable.day }),
  ]);
  return daily.length + channels.length + rolled.length;
};
