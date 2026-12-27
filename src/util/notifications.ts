import { db, notificationsTable, usersTable } from "@mutualzz/database";
import type { APINotification, NotificationType } from "@mutualzz/types";
import { MAX_NOTIFICATIONS_PER_USER } from "@mutualzz/validators";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  notInArray,
} from "drizzle-orm";
import { emitEvent } from "./RabbitMQ.ts";
import { sendInboxPush } from "./PushNotifications.ts";
import { Logger } from "@mutualzz/logger";

const logger = new Logger({ tag: "Notifications" });
import { Snowflake } from "./Snowflake.ts";

const NOTIFICATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

type NotificationRow = typeof notificationsTable.$inferSelect;

export const serializeNotification = (
  row: NotificationRow,
): APINotification => ({
  id: row.id.toString(),
  type: row.type,
  actorId: row.actorId?.toString() ?? null,
  channelId: row.channelId?.toString() ?? null,
  messageId: row.messageId?.toString() ?? null,
  data: row.data,
  createdAt: row.createdAt.toISOString(),
  readAt: row.readAt?.toISOString() ?? null,
});

interface CreateNotificationInput {
  userId: string;
  type: NotificationType;
  actorId?: string | null;
  channelId?: string | null;
  messageId?: string | null;
  data?: Record<string, string>;
}

const trimToLimit = async (userId: bigint) => {
  const newest = db
    .select({ id: notificationsTable.id })
    .from(notificationsTable)
    .where(eq(notificationsTable.userId, userId))
    .orderBy(desc(notificationsTable.id))
    .limit(MAX_NOTIFICATIONS_PER_USER);

  await db
    .delete(notificationsTable)
    .where(
      and(
        eq(notificationsTable.userId, userId),
        notInArray(notificationsTable.id, newest),
      ),
    );
};

export const createNotification = async (input: CreateNotificationInput) => {
  const userId = BigInt(input.userId);

  const [row] = await db
    .insert(notificationsTable)
    .values({
      id: BigInt(Snowflake.generate()),
      userId,
      type: input.type,
      actorId: input.actorId ? BigInt(input.actorId) : null,
      channelId: input.channelId ? BigInt(input.channelId) : null,
      messageId: input.messageId ? BigInt(input.messageId) : null,
      data: input.data ?? {},
    })
    .returning();

  await trimToLimit(userId);

  await emitEvent({
    event: "NotificationCreate",
    user_id: input.userId,
    data: serializeNotification(row),
  });

  void pushNotification(input).catch((error) =>
    logger.warn("Inbox push failed", error),
  );

  return row;
};

const pushContent = async (
  input: CreateNotificationInput,
): Promise<{ title: string; body: string } | null> => {
  switch (input.type) {
    case "reminder":
      return {
        title: "Reminder",
        body: "A message you wanted to come back to is due.",
      };
    case "scheduled_failed":
      return {
        title: "Scheduled message not sent",
        body: input.data?.reason || "Your scheduled message couldn't be sent.",
      };
    case "friend_accepted": {
      const actor = input.actorId
        ? await db.query.usersTable.findFirst({
            columns: { username: true, globalName: true },
            where: eq(usersTable.id, BigInt(input.actorId)),
          })
        : null;
      const name = actor?.globalName || actor?.username || "Someone";
      return {
        title: "Friend request accepted",
        body: `${name} accepted your friend request.`,
      };
    }
    case "space_flag_granted":
      return {
        title: "Your space was updated",
        body: `Mutualzz staff gave ${input.data?.spaceName ?? "your space"} the ${input.data?.flag ?? ""} flag.`,
      };
    case "space_flag_revoked":
      return {
        title: "Your space was updated",
        body: `Mutualzz staff removed the ${input.data?.flag ?? ""} flag from ${input.data?.spaceName ?? "your space"}.`,
      };
    case "space_partner_rejected":
      return {
        title: "Partner application declined",
        body: `Your partner application for ${input.data?.spaceName ?? "your space"} was declined.`,
      };
    case "space_discovery_approved":
      return {
        title: "Your space is in Explore",
        body: `${input.data?.spaceName ?? "Your space"} is now listed in Explore.`,
      };
    case "space_discovery_rejected":
      return {
        title: "Explore application declined",
        body: input.data?.reason
          ? `Your Explore application for ${input.data?.spaceName ?? "your space"} was declined: ${input.data.reason}`
          : `Your Explore application for ${input.data?.spaceName ?? "your space"} was declined.`,
      };
    case "space_discovery_delisted":
      return {
        title: "Your space was removed from Explore",
        body: `Mutualzz staff removed ${input.data?.spaceName ?? "your space"} from Explore: ${input.data?.reason ?? ""}`,
      };
    case "space_discovery_application":
      return {
        title: "New Explore application",
        body: `${input.data?.spaceName ?? "A space"} applied to be listed in Explore.`,
      };
    case "space_vanity_changed":
      return {
        title: "Your space was updated",
        body: input.data?.code
          ? `Mutualzz staff changed the vanity URL of ${input.data.spaceName} to /invite/${input.data.code}.`
          : `Mutualzz staff removed the vanity URL of ${input.data?.spaceName ?? "your space"}.`,
      };
    case "theme_font_removed":
      return {
        title: "A font in your theme was removed",
        body: `${input.data?.fontName ?? "A font"} is no longer available, so ${input.data?.themeName ?? "your theme"} now uses the default font.`,
      };
    case "cosmetic_removed":
      return {
        title: "A cosmetic was removed",
        body: `${input.data?.cosmeticName ?? "A cosmetic"} was removed by Mutualzz staff and no longer shows anywhere.`,
      };
    case "child_safety_alert":
      return {
        title: "Child-safety alert",
        body: "Open the staff panel to review it.",
      };
    case "safety_media_removed":
      return {
        title: "An upload was removed",
        body: `${input.data?.filename ?? "Your upload"} was removed by ${input.data?.afterReview ? "Mutualzz staff after a review" : "the safety filter"}. If you think this is a mistake, contact support.`,
      };
    case "safety_post_marked_nsfw":
      return {
        title: "Your post was marked NSFW",
        body: `${input.data?.afterReview ? "Mutualzz staff" : "The safety filter"} marked your post NSFW, so only people who can see NSFW content see it.`,
      };
    case "safety_media_review":
      return {
        title: "An upload is being reviewed",
        body: `${input.data?.filename ?? "Your upload"} is hidden until our team reviews it.`,
      };
    case "safety_media_cleared":
      return {
        title: "An upload was approved",
        body:
          input.data?.targetType === "message_attachment" ||
          input.data?.targetType === "post_attachment"
            ? `${input.data?.filename ?? "Your upload"} was approved and is visible again.`
            : "Your image was approved. You can set it again now.",
      };
    case "safety_staff_alert":
      return {
        title: "Safety filter alert",
        body:
          input.data?.kind === "scanner_down"
            ? "The upload scanner is down. New media is held until it's back."
            : "Open the staff panel to review it.",
      };
    case "space_event_started":
      return {
        title: input.data?.eventName ?? "An event started",
        body: `Happening now in ${input.data?.spaceName ?? "a space"}.`,
      };
    case "scheduled_sent":
      return null;
  }
};

const pushNotification = async (input: CreateNotificationInput) => {
  const content = await pushContent(input);
  if (!content) return;
  await sendInboxPush({
    userId: input.userId,
    channelId: input.channelId,
    messageId: input.messageId,
    notificationType: input.type,
    ...content,
  });
};

export const countUnreadNotifications = async (userId: string) => {
  const [{ total }] = await db
    .select({ total: count() })
    .from(notificationsTable)
    .where(
      and(
        eq(notificationsTable.userId, BigInt(userId)),
        isNull(notificationsTable.readAt),
      ),
    );
  return total;
};

export const markNotificationsRead = async (
  userId: string,
  ids: string[] | "all",
) => {
  const now = new Date();
  const conditions = [
    eq(notificationsTable.userId, BigInt(userId)),
    isNull(notificationsTable.readAt),
  ];
  if (ids !== "all")
    conditions.push(
      inArray(
        notificationsTable.id,
        ids.map((id) => BigInt(id)),
      ),
    );

  const updated = await db
    .update(notificationsTable)
    .set({ readAt: now })
    .where(and(...conditions))
    .returning({ id: notificationsTable.id });

  if (updated.length > 0)
    await emitEvent({
      event: "NotificationRead",
      user_id: userId,
      data: {
        ids: updated.map((row) => row.id.toString()),
        readAt: now.toISOString(),
      },
    });

  return updated.length;
};

export const deleteExpiredNotifications = async () => {
  const removed = await db
    .delete(notificationsTable)
    .where(
      lt(
        notificationsTable.createdAt,
        new Date(Date.now() - NOTIFICATION_TTL_MS),
      ),
    )
    .returning({ id: notificationsTable.id });
  return removed.length;
};
