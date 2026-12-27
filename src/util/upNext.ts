import {
  db,
  messageRemindersTable,
  messagesTable,
  spaceEventInterestsTable,
  spaceEventsTable,
  spaceMembersTable,
} from "@mutualzz/database";
import { filterReadable } from "@mutualzz/gateway/util/MessageAccess";
import { SpaceEventStatus } from "@mutualzz/types";
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { publicUserColumns } from "./Helpers.ts";
import { formatPushNotificationBody } from "./pushNotificationContent.js";
import { isEventVisibleTo, spaceEventViewer } from "./spaceEvents.ts";

const UP_NEXT_LIMIT = 8;
const CANDIDATE_LIMIT = 50;

export interface UpNextItem {
  kind: "event" | "reminder";
  id: string;
  title: string;
  subtitle: string;
  startsAt: string;
  endsAt: string | null;
  live: boolean;
  spaceId: string | null;
  channelId: string | null;
}

const upcomingEvents = async (userId: string): Promise<UpNextItem[]> => {
  const rows = await db
    .select({ event: spaceEventsTable })
    .from(spaceEventInterestsTable)
    .innerJoin(
      spaceEventsTable,
      eq(spaceEventsTable.id, spaceEventInterestsTable.eventId),
    )
    .innerJoin(
      spaceMembersTable,
      and(
        eq(spaceMembersTable.spaceId, spaceEventsTable.spaceId),
        eq(spaceMembersTable.userId, spaceEventInterestsTable.userId),
      ),
    )
    .where(
      and(
        eq(spaceEventInterestsTable.userId, BigInt(userId)),
        inArray(spaceEventsTable.status, [
          SpaceEventStatus.Scheduled,
          SpaceEventStatus.Active,
        ]),
      ),
    )
    .orderBy(asc(spaceEventsTable.startsAt), asc(spaceEventsTable.id))
    .limit(CANDIDATE_LIMIT);

  const spaceIds = [
    ...new Set(rows.map(({ event }) => event.spaceId.toString())),
  ];
  const viewers = new Map(
    await Promise.all(
      spaceIds.map(
        async (spaceId) =>
          [spaceId, await spaceEventViewer(spaceId, userId)] as const,
      ),
    ),
  );

  return rows.flatMap(({ event }) => {
    const viewer = viewers.get(event.spaceId.toString());
    if (!viewer || !isEventVisibleTo(event, viewer)) return [];
    return [
      {
        kind: "event" as const,
        id: event.id.toString(),
        title: event.name,
        subtitle: viewer.space.name,
        startsAt: event.startsAt.toISOString(),
        endsAt: event.endsAt?.toISOString() ?? null,
        live: event.status === SpaceEventStatus.Active,
        spaceId: event.spaceId.toString(),
        channelId: event.channelId?.toString() ?? null,
      },
    ];
  });
};

const pendingReminders = async (userId: string): Promise<UpNextItem[]> => {
  const rows = await db.query.messageRemindersTable.findMany({
    where: and(
      eq(messageRemindersTable.userId, BigInt(userId)),
      isNull(messageRemindersTable.firedAt),
      gt(messageRemindersTable.remindAt, new Date()),
    ),
    orderBy: asc(messageRemindersTable.remindAt),
    limit: CANDIDATE_LIMIT,
  });

  const readableRows = (await filterReadable(userId, rows)).slice(
    0,
    UP_NEXT_LIMIT,
  );
  if (readableRows.length === 0) return [];

  const messages = await db.query.messagesTable.findMany({
    columns: { id: true, content: true, spaceId: true },
    where: inArray(
      messagesTable.id,
      readableRows.map((row) => row.messageId),
    ),
    with: { author: { columns: publicUserColumns } },
  });
  const messagesById = new Map(
    messages.map((message) => [message.id.toString(), message]),
  );

  return readableRows.flatMap((row) => {
    const message = messagesById.get(row.messageId.toString());
    if (!message) return [];
    const authorName =
      message.author?.globalName || message.author?.username || "Someone";
    return [
      {
        kind: "reminder" as const,
        id: row.messageId.toString(),
        title: formatPushNotificationBody(message.content, authorName),
        subtitle: authorName,
        startsAt: row.remindAt.toISOString(),
        endsAt: null,
        live: false,
        spaceId: message.spaceId?.toString() ?? null,
        channelId: row.channelId.toString(),
      },
    ];
  });
};

export const getUpNext = async (userId: string): Promise<UpNextItem[]> => {
  const [events, reminders] = await Promise.all([
    upcomingEvents(userId),
    pendingReminders(userId),
  ]);
  return [...events, ...reminders]
    .sort((left, right) => left.startsAt.localeCompare(right.startsAt))
    .slice(0, UP_NEXT_LIMIT);
};
