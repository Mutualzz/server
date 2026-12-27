import { BitField, readStateFlags } from "@mutualzz/bitfield";
import {
  channelRecipientsTable,
  channelsTable,
  db,
  messagesTable,
  readStatesTable,
} from "@mutualzz/database";
import { filterReadable } from "@mutualzz/gateway/util/MessageAccess";
import {
  type APIChannel,
  ChannelType,
  isNotificationMuteActive,
  NotificationLevel,
  ReadStateType,
} from "@mutualzz/types";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { getIdsBlockedByUser } from "./blocks.ts";
import { getChannel, getSpace, publicUserColumns } from "./Helpers.ts";
import {
  buildAuthorAvatarUrl,
  type PushAuthorAvatar,
} from "./pushNotificationAvatar.js";
import { formatPushNotificationBody } from "./pushNotificationContent.js";

const INBOX_LIMIT = 6;
const CANDIDATE_LIMIT = 50;
export const DM_TYPES = [ChannelType.DM, ChannelType.GroupDM];

export interface WidgetInboxItem {
  kind: "dm" | "mention";
  channelId: string;
  messageId: string;
  authorName: string;
  place: string | null;
  body: string;
  avatarUrl: string | null;
}

interface UnreadRow {
  kind: WidgetInboxItem["kind"];
  channelId: bigint;
  messageId: bigint;
}

export const readCursor = sql`GREATEST(COALESCE(${readStatesTable.lastMessageId}, 0), COALESCE(${readStatesTable.lastAckedId}, 0))`;

export const isMuted = (state: {
  flags: bigint | null;
  notificationLevel: number | null;
  mutedUntil: Date | null;
}) =>
  state.notificationLevel === NotificationLevel.Nothing ||
  isNotificationMuteActive(state.mutedUntil) ||
  BitField.fromBits(readStateFlags, state.flags ?? 0n).has("Muted");

const unreadDirectMessages = async (
  userId: string,
  blockedIds: bigint[],
): Promise<UnreadRow[]> => {
  const latestMessage = db
    .select({ id: messagesTable.id, authorId: messagesTable.authorId })
    .from(messagesTable)
    .where(
      and(
        eq(messagesTable.channelId, channelsTable.id),
        blockedIds.length > 0
          ? or(
              isNull(messagesTable.authorId),
              notInArray(messagesTable.authorId, blockedIds),
            )
          : undefined,
      ),
    )
    .orderBy(desc(messagesTable.id))
    .limit(1)
    .as("latest_message");

  const rows = await db
    .select({
      channelId: channelsTable.id,
      messageId: latestMessage.id,
      flags: readStatesTable.flags,
      notificationLevel: readStatesTable.notificationLevel,
      mutedUntil: readStatesTable.mutedUntil,
    })
    .from(channelRecipientsTable)
    .innerJoin(
      channelsTable,
      eq(channelsTable.id, channelRecipientsTable.channelId),
    )
    .leftJoin(
      readStatesTable,
      and(
        eq(readStatesTable.channelId, channelsTable.id),
        eq(readStatesTable.userId, channelRecipientsTable.userId),
        eq(readStatesTable.type, ReadStateType.Messages),
      ),
    )
    .innerJoinLateral(latestMessage, sql`true`)
    .where(
      and(
        eq(channelRecipientsTable.userId, BigInt(userId)),
        eq(channelRecipientsTable.closed, false),
        inArray(channelsTable.type, DM_TYPES),
        gt(channelsTable.lastMessageId, readCursor),
        gt(latestMessage.id, readCursor),
        sql`${latestMessage.authorId} is distinct from ${BigInt(userId)}`,
      ),
    )
    .orderBy(desc(latestMessage.id))
    .limit(CANDIDATE_LIMIT);

  return rows
    .filter((row) => !isMuted(row))
    .map(({ channelId, messageId }) => ({ kind: "dm", channelId, messageId }));
};

const unreadMentions = async (
  userId: string,
  blockedIds: bigint[],
): Promise<UnreadRow[]> => {
  const rows = await db
    .select({ channelId: messagesTable.channelId, messageId: messagesTable.id })
    .from(readStatesTable)
    .innerJoin(
      messagesTable,
      eq(messagesTable.id, readStatesTable.lastMentionMessageId),
    )
    .where(
      and(
        eq(readStatesTable.userId, BigInt(userId)),
        eq(readStatesTable.type, ReadStateType.Messages),
        gt(readStatesTable.mentionCount, 0),
        isNotNull(messagesTable.spaceId),
        gt(messagesTable.id, readCursor),
        blockedIds.length > 0
          ? or(
              isNull(messagesTable.authorId),
              notInArray(messagesTable.authorId, blockedIds),
            )
          : undefined,
      ),
    )
    .orderBy(desc(messagesTable.id))
    .limit(CANDIDATE_LIMIT);

  return (await filterReadable(userId, rows)).map((row) => ({
    kind: "mention",
    ...row,
  }));
};

export const groupChatName = (channel: APIChannel, viewerId: string) => {
  if (channel.name?.trim()) return channel.name.trim();
  const names = (channel.recipients ?? [])
    .filter((recipient) => String(recipient.id) !== viewerId)
    .map((recipient) => recipient.globalName || recipient.username);
  return names.join(", ") || "Group DM";
};

const channelPlace = async (channelId: string, viewerId: string) => {
  const channel = await getChannel(channelId);
  if (!channel || channel.type === ChannelType.DM) return null;

  if (channel.type === ChannelType.GroupDM)
    return groupChatName(channel, viewerId);

  const space = channel.spaceId ? await getSpace(channel.spaceId) : null;
  return [space?.name, `#${channel.name ?? "channel"}`]
    .filter(Boolean)
    .join(" ");
};

export const getWidgetInbox = async (userId: string) => {
  const blockedIds = [...(await getIdsBlockedByUser(userId))].map(BigInt);
  const [directMessages, mentions] = await Promise.all([
    unreadDirectMessages(userId, blockedIds),
    unreadMentions(userId, blockedIds),
  ]);

  const unread = [...directMessages, ...mentions].sort((left, right) =>
    right.messageId > left.messageId ? 1 : -1,
  );
  const latest = unread.slice(0, INBOX_LIMIT);
  if (latest.length === 0) return { unreadCount: 0, items: [] };

  const messages = await db.query.messagesTable.findMany({
    columns: { id: true, content: true },
    where: inArray(
      messagesTable.id,
      latest.map((row) => row.messageId),
    ),
    with: { author: { columns: publicUserColumns } },
  });
  const messagesById = new Map(
    messages.map((message) => [message.id, message]),
  );

  const items = await Promise.all(
    latest.map(async (row): Promise<WidgetInboxItem[]> => {
      const message = messagesById.get(row.messageId);
      if (!message) return [];

      const { author } = message;
      const authorName = author?.globalName || author?.username || "Someone";
      const channelId = row.channelId.toString();
      const avatar: PushAuthorAvatar | null = author && {
        id: author.id.toString(),
        avatar: author.avatar,
        defaultAvatar: author.defaultAvatar,
      };
      return [
        {
          kind: row.kind,
          channelId,
          messageId: row.messageId.toString(),
          authorName,
          place: await channelPlace(channelId, userId),
          body: formatPushNotificationBody(message.content, authorName),
          avatarUrl: (avatar && buildAuthorAvatarUrl(avatar)) ?? null,
        },
      ];
    }),
  );

  return { unreadCount: unread.length, items: items.flat() };
};
