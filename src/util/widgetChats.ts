import {
  channelRecipientsTable,
  channelsTable,
  db,
  messagesTable,
  readStatesTable,
} from "@mutualzz/database";
import {
  CDNRoutes,
  ChannelType,
  ImageFormat,
  ReadStateType,
} from "@mutualzz/types";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getIdsBlockedByUser } from "./blocks.ts";
import { getChannel, publicUserColumns } from "./Helpers.ts";
import { buildAuthorAvatarUrl, buildCdnUrl } from "./pushNotificationAvatar.js";
import { formatPushNotificationBody } from "./pushNotificationContent.js";
import { DM_TYPES, groupChatName, readCursor } from "./widgetInbox.ts";

const CHAT_LIMIT = 4;

export interface WidgetChat {
  id: string;
  name: string;
  avatarUrl: string | null;
  unread: boolean;
  lastMessageId: string | null;
  lastMessage: string | null;
}

export const getWidgetChats = async (
  userId: string,
  channelIds: string[],
): Promise<WidgetChat[]> => {
  const rows = await db
    .select({
      channelId: channelsTable.id,
      lastMessageId: channelsTable.lastMessageId,
      hasNewer: sql<boolean>`coalesce(${channelsTable.lastMessageId}, 0) > ${readCursor}`,
      mentionCount: readStatesTable.mentionCount,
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
    .where(
      and(
        eq(channelRecipientsTable.userId, BigInt(userId)),
        inArray(channelsTable.type, DM_TYPES),
        channelIds.length > 0
          ? inArray(channelsTable.id, channelIds.map(BigInt))
          : eq(channelRecipientsTable.closed, false),
      ),
    )
    .orderBy(sql`${channelsTable.lastMessageId} desc nulls last`)
    .limit(CHAT_LIMIT);
  if (rows.length === 0) return [];

  const messageIds = rows.flatMap((row) => row.lastMessageId ?? []);
  const [messages, blockedIds] = await Promise.all([
    messageIds.length > 0
      ? db.query.messagesTable.findMany({
          columns: { id: true, content: true, authorId: true },
          where: inArray(messagesTable.id, messageIds),
          with: { author: { columns: publicUserColumns } },
          orderBy: desc(messagesTable.id),
        })
      : [],
    getIdsBlockedByUser(userId),
  ]);
  const messagesById = new Map(
    messages.map((message) => [message.id, message]),
  );
  const blocked = new Set([...blockedIds].map(String));

  const chats = await Promise.all(
    rows.map(async (row): Promise<WidgetChat[]> => {
      const channel = await getChannel(row.channelId.toString());
      if (!channel) return [];

      const channelId = row.channelId.toString();
      const isGroup = channel.type === ChannelType.GroupDM;
      const person = (channel.recipients ?? []).find(
        (recipient) => String(recipient.id) !== userId,
      );
      const groupIconUrl =
        isGroup && channel.icon
          ? buildCdnUrl(
              CDNRoutes.channelIcon(
                channelId,
                channel.icon,
                ImageFormat.PNG,
                128,
              ),
            )
          : undefined;
      const personAvatarUrl =
        !isGroup && person
          ? buildAuthorAvatarUrl({ ...person, id: String(person.id) })
          : undefined;

      const message = row.lastMessageId
        ? messagesById.get(row.lastMessageId)
        : undefined;
      const authorId = message?.authorId?.toString();
      const isOwn = authorId === userId;
      const isBlocked = authorId !== undefined && blocked.has(authorId);
      const authorName =
        message?.author?.globalName || message?.author?.username || "Someone";
      const body =
        message && !isBlocked
          ? formatPushNotificationBody(message.content, authorName)
          : null;
      const prefix = isOwn ? "You: " : isGroup ? `${authorName}: ` : "";

      return [
        {
          id: channelId,
          name: isGroup
            ? groupChatName(channel, userId)
            : person?.globalName || person?.username || "Direct Message",
          avatarUrl: groupIconUrl ?? personAvatarUrl ?? null,
          unread:
            !isOwn &&
            !isBlocked &&
            message !== undefined &&
            (row.hasNewer || (row.mentionCount ?? 0) > 0),
          lastMessageId: message ? message.id.toString() : null,
          lastMessage: body === null ? null : prefix + body,
        },
      ];
    }),
  );
  return chats.flat();
};
