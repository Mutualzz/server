import {
  db,
  spaceEventInterestsTable,
  spaceEventsTable,
  spaceMembersTable,
} from "@mutualzz/database";
import { VoiceStateRedis } from "@mutualzz/gateway/voice/VoiceState.redis";
import { Logger } from "@mutualzz/logger";
import {
  type APISpace,
  type APISpaceEvent,
  type APISpaceEventForUser,
  type APISpaceEventInterestedUser,
  type APISpaceEventRecurrence,
  ChannelType,
  type GatewaySpaceEventUserPayload,
  HttpException,
  HttpStatusCode,
  isFinalSpaceEventStatus,
  SpaceEventEntityType,
  SpaceEventStatus,
} from "@mutualzz/types";
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
} from "drizzle-orm";
import { createConcurrencyLimit } from "./concurrencyLimit.ts";
import { fireAndForget } from "./fireAndForget.ts";
import {
  getMember,
  getMemberRoles,
  getSpaceHydrated,
  publicUserColumns,
} from "./Helpers.ts";
import { createNotification } from "./notifications.ts";
import { canSeeNsfw, isNsfwChannel } from "./nsfw.ts";
import { filterVisibleChannelsForUser } from "./permissions/util";
import { emitEvent } from "./RabbitMQ.ts";
import { nextOccurrence } from "./spaceEventRecurrence.ts";
import { deleteSpaceImage } from "./spaceImages.ts";

const logger = new Logger({ tag: "SpaceEvents" });

export const SPACE_EVENT_UNSTARTED_CANCEL_MS = 3 * 60 * 60 * 1000;
export const SPACE_EVENT_EMPTY_END_MS = 5 * 60 * 1000;
const SWEEP_BATCH = 100;
const LIVE_STATUSES = [SpaceEventStatus.Scheduled, SpaceEventStatus.Active];

export type SpaceEventRow = typeof spaceEventsTable.$inferSelect;

const notifyLimit = createConcurrencyLimit(8);

export const serializeSpaceEvent = (
  row: SpaceEventRow,
  interestedCount: number,
): APISpaceEvent => ({
  id: row.id.toString(),
  spaceId: row.spaceId.toString(),
  creatorId: row.creatorId?.toString() ?? null,
  name: row.name,
  description: row.description,
  startsAt: row.startsAt.toISOString(),
  endsAt: row.endsAt?.toISOString() ?? null,
  entityType: row.entityType as SpaceEventEntityType,
  channelId: row.channelId?.toString() ?? null,
  location: row.location,
  image: row.image,
  status: row.status as SpaceEventStatus,
  recurrence: row.recurrence ?? null,
  interestedCount,
  createdAt: row.createdAt.toISOString(),
});

const memberInterestJoin = and(
  eq(spaceMembersTable.spaceId, spaceEventsTable.spaceId),
  eq(spaceMembersTable.userId, spaceEventInterestsTable.userId),
);

export const interestedCounts = async (eventIds: bigint[]) => {
  const counts = new Map<string, number>();
  if (eventIds.length === 0) return counts;

  const rows = await db
    .select({ eventId: spaceEventInterestsTable.eventId, total: count() })
    .from(spaceEventInterestsTable)
    .innerJoin(
      spaceEventsTable,
      eq(spaceEventsTable.id, spaceEventInterestsTable.eventId),
    )
    .innerJoin(spaceMembersTable, memberInterestJoin)
    .where(inArray(spaceEventInterestsTable.eventId, eventIds))
    .groupBy(spaceEventInterestsTable.eventId);

  for (const row of rows) counts.set(row.eventId.toString(), row.total);
  return counts;
};

const interestedCount = async (eventId: bigint) =>
  (await interestedCounts([eventId])).get(eventId.toString()) ?? 0;

export const serializeWithCount = async (row: SpaceEventRow) =>
  serializeSpaceEvent(row, await interestedCount(row.id));

export interface SpaceEventViewer {
  space: APISpace;
  visibleChannelIds: Set<string>;
  canSeeNsfw: boolean;
}

export const spaceEventViewer = async (
  spaceId: string,
  userId: string,
): Promise<SpaceEventViewer> => {
  const space = await getSpaceHydrated(spaceId);
  if (!space)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  const roleIds = (await getMemberRoles(spaceId, userId)).map((role) =>
    String(role.id),
  );
  return {
    space,
    visibleChannelIds: new Set(
      filterVisibleChannelsForUser(space, BigInt(userId), roleIds).map(
        (channel) => String(channel.id),
      ),
    ),
    canSeeNsfw: await canSeeNsfw(userId),
  };
};

export const isEventVisibleTo = (
  row: Pick<SpaceEventRow, "channelId">,
  viewer: SpaceEventViewer,
) => {
  if (!row.channelId) return true;
  const channelId = row.channelId.toString();
  if (!viewer.visibleChannelIds.has(channelId)) return false;
  const channel = viewer.space.channels?.find(
    (candidate) => String(candidate.id) === channelId,
  );
  if (!channel) return false;
  return viewer.canSeeNsfw || !isNsfwChannel(channel, viewer.space);
};

export const assertSpaceMember = async (spaceId: string, userId: string) => {
  if (!(await getMember(spaceId, userId, true)))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not a member of this space",
    );
};

export const findSpaceEvent = async (spaceId: string, eventId: string) => {
  const row = await db.query.spaceEventsTable.findFirst({
    where: and(
      eq(spaceEventsTable.id, BigInt(eventId)),
      eq(spaceEventsTable.spaceId, BigInt(spaceId)),
    ),
  });
  if (!row || isFinalSpaceEventStatus(row.status as SpaceEventStatus))
    throw new HttpException(HttpStatusCode.NotFound, "Event not found");
  return row;
};

export const findVisibleSpaceEvent = async (
  spaceId: string,
  eventId: string,
  userId: string,
) => {
  const row = await findSpaceEvent(spaceId, eventId);
  const viewer = await spaceEventViewer(spaceId, userId);
  if (!isEventVisibleTo(row, viewer))
    throw new HttpException(HttpStatusCode.NotFound, "Event not found");
  return row;
};

const interestedEventIds = async (userId: string, eventIds: bigint[]) => {
  if (eventIds.length === 0) return new Set<string>();
  const rows = await db
    .select({ eventId: spaceEventInterestsTable.eventId })
    .from(spaceEventInterestsTable)
    .where(
      and(
        eq(spaceEventInterestsTable.userId, BigInt(userId)),
        inArray(spaceEventInterestsTable.eventId, eventIds),
      ),
    );
  return new Set(rows.map((row) => row.eventId.toString()));
};

export const forUser = async (
  rows: SpaceEventRow[],
  userId: string,
): Promise<APISpaceEventForUser[]> => {
  const eventIds = rows.map((row) => row.id);
  const [counts, mine] = await Promise.all([
    interestedCounts(eventIds),
    interestedEventIds(userId, eventIds),
  ]);
  return rows.map((row) => ({
    ...serializeSpaceEvent(row, counts.get(row.id.toString()) ?? 0),
    interested: mine.has(row.id.toString()),
  }));
};

export const listSpaceEvents = async (spaceId: string, userId: string) => {
  const [rows, viewer] = await Promise.all([
    db
      .select()
      .from(spaceEventsTable)
      .where(
        and(
          eq(spaceEventsTable.spaceId, BigInt(spaceId)),
          inArray(spaceEventsTable.status, LIVE_STATUSES),
        ),
      )
      .orderBy(asc(spaceEventsTable.startsAt), asc(spaceEventsTable.id)),
    spaceEventViewer(spaceId, userId),
  ]);
  return forUser(
    rows.filter((row) => isEventVisibleTo(row, viewer)),
    userId,
  );
};

export const countLiveSpaceEvents = async (spaceId: string) => {
  const [{ total }] = await db
    .select({ total: count() })
    .from(spaceEventsTable)
    .where(
      and(
        eq(spaceEventsTable.spaceId, BigInt(spaceId)),
        inArray(spaceEventsTable.status, LIVE_STATUSES),
      ),
    );
  return total;
};

export const assertVoiceEventChannel = (space: APISpace, channelId: string) => {
  const channel = space.channels?.find(
    (candidate) => String(candidate.id) === channelId,
  );
  if (!channel || channel.type !== ChannelType.Voice)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Voice events need a voice channel in this space",
    );
  return channel;
};

export const listInterestedUsers = async (
  eventId: bigint,
  after: string | undefined,
  limit: number,
): Promise<APISpaceEventInterestedUser[]> => {
  const rows = await db
    .select({ userId: spaceEventInterestsTable.userId })
    .from(spaceEventInterestsTable)
    .innerJoin(
      spaceEventsTable,
      eq(spaceEventsTable.id, spaceEventInterestsTable.eventId),
    )
    .innerJoin(spaceMembersTable, memberInterestJoin)
    .where(
      and(
        eq(spaceEventInterestsTable.eventId, eventId),
        after ? gt(spaceEventInterestsTable.userId, BigInt(after)) : undefined,
      ),
    )
    .orderBy(asc(spaceEventInterestsTable.userId))
    .limit(limit);
  if (rows.length === 0) return [];

  const users = await db.query.usersTable.findMany({
    columns: publicUserColumns,
    where: (table, { inArray: within }) =>
      within(
        table.id,
        rows.map((row) => row.userId),
      ),
  });
  const usersById = new Map(users.map((user) => [String(user.id), user]));

  return rows.map((row) => ({
    userId: row.userId.toString(),
    user: (usersById.get(row.userId.toString()) as never) ?? null,
  }));
};

export const emitSpaceEventUpsert = async (
  event: "SpaceEventCreate" | "SpaceEventUpdate",
  data: APISpaceEvent,
) => {
  await emitEvent({ event, space_id: data.spaceId, data });
};

export const emitSpaceEventDelete = async (spaceId: string, id: string) => {
  await emitEvent({
    event: "SpaceEventDelete",
    space_id: spaceId,
    data: { id, spaceId },
  });
};

export const emitSpaceEventUser = async (
  event: "SpaceEventUserAdd" | "SpaceEventUserRemove",
  row: SpaceEventRow,
  userId: string,
) => {
  const data: GatewaySpaceEventUserPayload = {
    eventId: row.id.toString(),
    spaceId: row.spaceId.toString(),
    channelId: row.channelId?.toString() ?? null,
    userId,
    interestedCount: await interestedCount(row.id),
  };
  await emitEvent({ event, space_id: data.spaceId, data });
};

const occurrenceAfter = (
  recurrence: APISpaceEventRecurrence,
  row: SpaceEventRow,
  now: Date,
) => {
  const floor = new Date(
    Math.max(now.getTime(), row.endsAt?.getTime() ?? row.startsAt.getTime()),
  );
  const next = nextOccurrence(recurrence, row.startsAt, floor);
  if (!next) return null;
  const duration = row.endsAt
    ? row.endsAt.getTime() - row.startsAt.getTime()
    : null;
  return {
    startsAt: next,
    endsAt: duration === null ? null : new Date(next.getTime() + duration),
  };
};

const finishOrRoll = (
  row: SpaceEventRow,
  finalStatus: SpaceEventStatus.Completed | SpaceEventStatus.Canceled,
  now: Date,
) => {
  const next = row.recurrence
    ? occurrenceAfter(row.recurrence, row, now)
    : null;
  if (!next) return { status: finalStatus, emptySince: null };
  return {
    status: SpaceEventStatus.Scheduled,
    startsAt: next.startsAt,
    endsAt: next.endsAt,
    emptySince: null,
  };
};

const applyTransition = async (
  row: SpaceEventRow,
  from: SpaceEventStatus,
  values: Partial<typeof spaceEventsTable.$inferInsert>,
) => {
  const [updated] = await db
    .update(spaceEventsTable)
    .set(values)
    .where(
      and(eq(spaceEventsTable.id, row.id), eq(spaceEventsTable.status, from)),
    )
    .returning();
  return updated ?? null;
};

const announceTransition = async (updated: SpaceEventRow) => {
  await emitSpaceEventUpsert(
    "SpaceEventUpdate",
    await serializeWithCount(updated),
  );
  if (
    isFinalSpaceEventStatus(updated.status as SpaceEventStatus) &&
    updated.image
  )
    fireAndForget(
      () =>
        deleteSpaceImage(
          "eventCover",
          updated.spaceId.toString(),
          updated.image!,
        ),
      { label: "s3:delete-space-eventCover (event finished)" },
    );
};

export const startSpaceEvent = async (row: SpaceEventRow) => {
  const updated = await applyTransition(row, SpaceEventStatus.Scheduled, {
    status: SpaceEventStatus.Active,
    emptySince: null,
  });
  if (!updated) return null;
  await announceTransition(updated);
  fireAndForget(() => notifyEventStarted(updated), {
    label: "notify:space-event-started",
  });
  return updated;
};

export const endSpaceEvent = async (row: SpaceEventRow, now = new Date()) => {
  const updated = await applyTransition(
    row,
    SpaceEventStatus.Active,
    finishOrRoll(row, SpaceEventStatus.Completed, now),
  );
  if (updated) await announceTransition(updated);
  return updated;
};

export const cancelSpaceEvent = async (
  row: SpaceEventRow,
  rollForward: boolean,
  now = new Date(),
) => {
  const updated = await applyTransition(
    row,
    SpaceEventStatus.Scheduled,
    rollForward
      ? finishOrRoll(row, SpaceEventStatus.Canceled, now)
      : { status: SpaceEventStatus.Canceled, emptySince: null },
  );
  if (updated) await announceTransition(updated);
  return updated;
};

const notifyEventStarted = async (row: SpaceEventRow) => {
  const spaceId = row.spaceId.toString();
  const space = await getSpaceHydrated(spaceId);
  if (!space) return;

  const interested = await db
    .select({ userId: spaceEventInterestsTable.userId })
    .from(spaceEventInterestsTable)
    .innerJoin(
      spaceEventsTable,
      eq(spaceEventsTable.id, spaceEventInterestsTable.eventId),
    )
    .innerJoin(spaceMembersTable, memberInterestJoin)
    .where(eq(spaceEventInterestsTable.eventId, row.id));

  await Promise.all(
    interested.map(({ userId }) =>
      notifyLimit(async () => {
        const recipientId = userId.toString();
        try {
          if (row.channelId) {
            const viewer = await spaceEventViewer(spaceId, recipientId);
            if (!isEventVisibleTo(row, viewer)) return;
          }
          await createNotification({
            userId: recipientId,
            type: "space_event_started",
            channelId: row.channelId?.toString() ?? null,
            data: {
              spaceId,
              eventId: row.id.toString(),
              eventName: row.name,
              spaceName: space.name,
            },
          });
        } catch (error) {
          logger.warn("Event start notification failed", error);
        }
      }),
    ),
  );
};

const dueRows = (where: ReturnType<typeof and>) =>
  db.select().from(spaceEventsTable).where(where).limit(SWEEP_BATCH);

const voiceChannelIsEmpty = async (row: SpaceEventRow) =>
  !row.channelId ||
  (
    await VoiceStateRedis.listChannelStates(
      row.spaceId.toString(),
      row.channelId.toString(),
    )
  ).length === 0;

const sweepActiveVoiceEvents = async (now: Date) => {
  const active = await dueRows(
    and(
      eq(spaceEventsTable.status, SpaceEventStatus.Active),
      eq(spaceEventsTable.entityType, SpaceEventEntityType.Voice),
    ),
  );

  let processed = 0;
  for (const row of active) {
    const empty = await voiceChannelIsEmpty(row);
    if (!empty) {
      if (row.emptySince)
        await db
          .update(spaceEventsTable)
          .set({ emptySince: null })
          .where(eq(spaceEventsTable.id, row.id));
      continue;
    }
    if (!row.emptySince) {
      await db
        .update(spaceEventsTable)
        .set({ emptySince: now })
        .where(
          and(
            eq(spaceEventsTable.id, row.id),
            isNull(spaceEventsTable.emptySince),
          ),
        );
      continue;
    }
    if (now.getTime() - row.emptySince.getTime() < SPACE_EVENT_EMPTY_END_MS)
      continue;
    if (await endSpaceEvent(row, now)) processed++;
  }
  return processed;
};

export const sweepSpaceEvents = async () => {
  const now = new Date();
  let processed = 0;

  const externalToStart = await dueRows(
    and(
      eq(spaceEventsTable.status, SpaceEventStatus.Scheduled),
      eq(spaceEventsTable.entityType, SpaceEventEntityType.External),
      lte(spaceEventsTable.startsAt, now),
    ),
  );
  for (const row of externalToStart)
    if (await startSpaceEvent(row)) processed++;

  const externalToEnd = await dueRows(
    and(
      eq(spaceEventsTable.status, SpaceEventStatus.Active),
      eq(spaceEventsTable.entityType, SpaceEventEntityType.External),
      isNotNull(spaceEventsTable.endsAt),
      lte(spaceEventsTable.endsAt, now),
    ),
  );
  for (const row of externalToEnd)
    if (await endSpaceEvent(row, now)) processed++;

  const voiceNotStarted = await dueRows(
    and(
      eq(spaceEventsTable.status, SpaceEventStatus.Scheduled),
      eq(spaceEventsTable.entityType, SpaceEventEntityType.Voice),
      lte(
        spaceEventsTable.startsAt,
        new Date(now.getTime() - SPACE_EVENT_UNSTARTED_CANCEL_MS),
      ),
    ),
  );
  for (const row of voiceNotStarted)
    if (await cancelSpaceEvent(row, true, now)) processed++;

  processed += await sweepActiveVoiceEvents(now);
  return processed;
};

export const spaceEventCoverImages = async (spaceId: string) => {
  const rows = await db
    .select({ image: spaceEventsTable.image })
    .from(spaceEventsTable)
    .where(
      and(
        eq(spaceEventsTable.spaceId, BigInt(spaceId)),
        isNotNull(spaceEventsTable.image),
      ),
    );
  return rows
    .map((row) => row.image)
    .filter((image): image is string => !!image);
};
