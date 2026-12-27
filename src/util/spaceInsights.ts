import {
  db,
  spaceMemberEventsTable,
  spaceVisitsTable,
  spaceVoiceSessionsTable,
  userSettingsTable,
} from "@mutualzz/database";
import {
  type Snowflake as SnowflakeId,
  type SpaceJoinSource,
  SpaceMemberEventType,
} from "@mutualzz/types";
import { eq, lt, sql } from "drizzle-orm";
import { fireAndForget } from "./fireAndForget";
import { redis } from "./Redis";
import { Snowflake } from "./Snowflake";
import {
  SPACE_INSIGHTS_RETENTION_MS,
  utcDay,
  voiceSessionWindow,
} from "./spaceInsightsTime";

export {
  endsVoiceSession,
  SPACE_INSIGHTS_RETENTION_MS,
  utcDay,
  voiceSessionWindow,
} from "./spaceInsightsTime";

const VISIT_KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

type Id = SnowflakeId | bigint;

export const visitKey = (spaceId: Id, userId: Id, day: string) =>
  `insights:visit:${day}:${spaceId}:${userId}`;

export const sharesSpaceInsights = async (userId: Id) => {
  const settings = await db.query.userSettingsTable.findFirst({
    columns: { shareSpaceInsights: true },
    where: eq(userSettingsTable.userId, BigInt(userId)),
  });
  return settings?.shareSpaceInsights ?? true;
};

export const insertMemberEvent = async (event: {
  spaceId: Id;
  userId: Id;
  type: SpaceMemberEventType;
  source?: SpaceJoinSource | null;
  inviteCode?: string | null;
}) => {
  await db.insert(spaceMemberEventsTable).values({
    id: BigInt(Snowflake.generate()),
    spaceId: BigInt(event.spaceId),
    userId: BigInt(event.userId),
    type: event.type,
    source:
      event.type === SpaceMemberEventType.Join ? (event.source ?? null) : null,
    inviteCode:
      event.type === SpaceMemberEventType.Join
        ? (event.inviteCode ?? null)
        : null,
  });
};

export const recordMemberJoin = (
  spaceId: Id,
  userId: Id,
  source: SpaceJoinSource,
  inviteCode: string | null = null,
) =>
  fireAndForget(
    () =>
      insertMemberEvent({
        spaceId,
        userId,
        type: SpaceMemberEventType.Join,
        source,
        inviteCode,
      }),
    { label: "insights:member-join", meta: { spaceId: String(spaceId) } },
  );

export const recordMemberLeave = (
  spaceId: Id,
  userId: Id,
  type:
    | SpaceMemberEventType.Leave
    | SpaceMemberEventType.Kick
    | SpaceMemberEventType.Ban,
) =>
  fireAndForget(() => insertMemberEvent({ spaceId, userId, type }), {
    label: "insights:member-leave",
    meta: { spaceId: String(spaceId) },
  });

export interface EndedVoiceSession {
  userId: Id;
  spaceId: Id | null;
  channelId: Id | null;
  joinedAt?: number | null;
}

export const insertVoiceSession = async (
  session: EndedVoiceSession,
  endedAt: number,
) => {
  const window = voiceSessionWindow(session, endedAt);
  if (!window || session.spaceId == null || session.channelId == null)
    return false;
  await db.insert(spaceVoiceSessionsTable).values({
    id: BigInt(Snowflake.generate()),
    spaceId: BigInt(session.spaceId),
    channelId: BigInt(session.channelId),
    userId: BigInt(session.userId),
    startedAt: new Date(window.startedAt),
    endedAt: new Date(window.endedAt),
  });
  return true;
};

export const recordVoiceSession = (
  session: EndedVoiceSession,
  endedAt: number = Date.now(),
) =>
  fireAndForget(() => insertVoiceSession(session, endedAt), {
    label: "insights:voice-session",
    meta: { userId: String(session.userId) },
  });

export const insertSpaceVisit = async (
  spaceId: Id,
  userId: Id,
  channelId: Id,
  now: number = Date.now(),
) => {
  const day = utcDay(now);
  const key = visitKey(spaceId, userId, day);
  const added = await redis.sadd(key, String(channelId));
  if (added === 0) return false;
  await redis.expire(key, VISIT_KEY_TTL_SECONDS);
  if (!(await sharesSpaceInsights(userId))) return false;
  await db
    .insert(spaceVisitsTable)
    .values({
      spaceId: BigInt(spaceId),
      userId: BigInt(userId),
      day,
      channelsViewed: 1,
    })
    .onConflictDoUpdate({
      target: [
        spaceVisitsTable.spaceId,
        spaceVisitsTable.day,
        spaceVisitsTable.userId,
      ],
      set: { channelsViewed: sql`${spaceVisitsTable.channelsViewed} + 1` },
    });
  return true;
};

export const recordSpaceVisit = (spaceId: Id, userId: Id, channelId: Id) =>
  fireAndForget(() => insertSpaceVisit(spaceId, userId, channelId), {
    label: "insights:visit",
    meta: { spaceId: String(spaceId) },
  });

export const deleteExpiredSpaceInsightEvents = async (
  now: number = Date.now(),
) => {
  const cutoff = new Date(now - SPACE_INSIGHTS_RETENTION_MS);
  const [events, sessions, visits] = await Promise.all([
    db
      .delete(spaceMemberEventsTable)
      .where(lt(spaceMemberEventsTable.createdAt, cutoff))
      .returning({ id: spaceMemberEventsTable.id }),
    db
      .delete(spaceVoiceSessionsTable)
      .where(lt(spaceVoiceSessionsTable.endedAt, cutoff))
      .returning({ id: spaceVoiceSessionsTable.id }),
    db
      .delete(spaceVisitsTable)
      .where(lt(spaceVisitsTable.day, utcDay(cutoff)))
      .returning({ day: spaceVisitsTable.day }),
  ]);
  return events.length + sessions.length + visits.length;
};
