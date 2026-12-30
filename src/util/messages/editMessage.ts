import {
  deleteCache,
  getCache,
  invalidateCache,
  setCache,
} from "@mutualzz/cache";
import { db, messagesTable } from "@mutualzz/database";
import {
  type APIChannel,
  type APIComponentRow,
  type APIMessage,
  type APIPrivateUser,
  HttpException,
  HttpStatusCode,
  MessageType,
} from "@mutualzz/types";
import {
  buildEmbeds,
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  getChannel,
  getUser,
  hydrateMessagesForResponse,
  publicUserColumns,
  requireChannelPermissions,
  resolveExpressions,
  sanitizeContent,
} from "@mutualzz/util";
import { and, eq } from "drizzle-orm";
import { enforceAutoMod } from "../automod/enforce.ts";
import { requireBotForComponents } from "../bots.ts";
import { isNsfwChannelId } from "../nsfw";
import { requireChannelAccess } from "../permissions/channelAccess";
import { screenEmbeds } from "../nsfwScan/linkPreviewCheck";
import { resolveComponentEmojis } from "./componentEmojis.ts";
import { withComponentText } from "./componentText.ts";

interface EditMessageInput {
  author: APIPrivateUser;
  permissionUserId?: string;
  channelId: string;
  messageId: string;
  content?: string;
  components?: APIComponentRow[];
}

const findOwnMessage = async (
  channel: APIChannel,
  messageId: string,
  userId: string,
) => {
  let message = await getCache("message", messageId);
  if (!message || String(message.channelId) !== String(channel.id))
    message = await execNormalized<APIMessage>(
      db.query.messagesTable.findFirst({
        with: {
          author: { columns: publicUserColumns },
          channel: true,
        },
        where: and(
          eq(messagesTable.id, BigInt(messageId)),
          eq(messagesTable.channelId, BigInt(channel.id)),
        ),
      }),
    );

  if (!message)
    throw new HttpException(HttpStatusCode.NotFound, "Message not found");

  if (message.authorId !== userId)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You can only edit your own messages",
    );

  const messageType = Number(message.type ?? MessageType.Default);
  if (messageType !== MessageType.Default && messageType !== MessageType.Reply)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This message can't be edited",
    );

  return message;
};

const preservedEmbeds = (message: APIMessage) => {
  const content = message.content ?? "";
  return (message.embeds ?? []).filter(
    (embed) =>
      embed.type === "post" ||
      (embed.type === "gifv" &&
        !!embed.url?.includes("/attachments/") &&
        !content.includes(embed.url)),
  );
};

const deleteEmptiedMessage = async (
  channel: APIChannel,
  message: APIMessage,
): Promise<APIMessage> => {
  await db
    .delete(messagesTable)
    .where(eq(messagesTable.id, BigInt(message.id)));

  fireAndForgetAll([
    {
      label: "event:MessageDelete",
      run: () =>
        emitEvent({
          event: "MessageDelete",
          channel_id: channel.id,
          data: message,
        }),
    },
    {
      label: "cache:delete:message",
      run: () => deleteCache("message", message.id),
    },
    {
      label: "cache:invalidate:messages",
      run: () => invalidateCache("messages", channel.id),
    },
  ]);

  return { ...message, content: "", embeds: [] };
};

const getContentPermissions = async (channel: APIChannel, userId: string) => {
  if (!channel.spaceId) return { externalEmojis: false, embeds: true };

  try {
    const { permissions } = await requireChannelPermissions({
      channelId: channel.id,
      userId,
      needed: ["UseExternalEmojis", "EmbedLinks"],
      mode: "Any",
    });
    return {
      externalEmojis: permissions.has("UseExternalEmojis"),
      embeds: permissions.has("EmbedLinks"),
    };
  } catch {
    return { externalEmojis: false, embeds: false };
  }
};

const prepareContent = async (
  channel: APIChannel,
  message: APIMessage,
  userId: string,
  permissionUserId: string,
  content: string,
) => {
  const allowed = await getContentPermissions(channel, permissionUserId);
  const sanitized =
    content &&
    (await sanitizeContent(content, channel, userId, allowed.externalEmojis));
  const linkEmbeds = allowed.embeds
    ? await screenEmbeds(
        await buildEmbeds(sanitized),
        await isNsfwChannelId(channel.id),
      )
    : [];

  return {
    content: sanitized || null,
    embeds: [...linkEmbeds, ...preservedEmbeds(message)],
  };
};

export const editMessage = async ({
  author,
  permissionUserId = author.id,
  channelId,
  messageId,
  content,
  components,
}: EditMessageInput): Promise<APIMessage> => {
  requireBotForComponents(author, components);

  const channel = await getChannel(channelId);
  if (!channel)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

  await requireChannelAccess({
    channelId: channel.id,
    userId: permissionUserId,
    needed: ["ViewChannel"],
  });

  const message = await findOwnMessage(channel, messageId, author.id);

  const previousText = withComponentText(
    message.content,
    message.components ?? [],
  );
  const nextText = withComponentText(
    content ?? message.content,
    components ?? message.components ?? [],
  );
  if (channel.spaceId && nextText && nextText !== previousText)
    await enforceAutoMod({
      spaceId: channel.spaceId,
      author,
      source: "message",
      content: nextText,
      channelId: channel.id,
      parentChannelId: channel.parentId ?? null,
    });

  const hasOtherContent =
    preservedEmbeds(message).length > 0 ||
    (message.attachments?.length ?? 0) > 0 ||
    (message.expressionIds?.length ?? 0) > 0 ||
    (message.codedLinks?.length ?? 0) > 0;
  if (content === "" && !hasOtherContent)
    return deleteEmptiedMessage(channel, message);

  const resolvedComponents =
    components &&
    (await resolveComponentEmojis(components, {
      channelId: channel.id,
      userId: author.id,
      permissionUserId,
    }));

  const contentChanges =
    content === undefined
      ? {}
      : await prepareContent(
          channel,
          message,
          author.id,
          permissionUserId,
          content,
        );

  const result = await execNormalized<APIMessage>(
    db
      .update(messagesTable)
      .set({
        ...contentChanges,
        components: resolvedComponents,
        edited: true,
      })
      .where(eq(messagesTable.id, BigInt(message.id)))
      .returning()
      .then((rows) => rows[0]),
  );
  if (!result)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to update message",
    );

  const [updated] = await hydrateMessagesForResponse(
    [
      {
        ...result,
        channel,
        author: await getUser(message.authorId),
        expressions: await resolveExpressions(
          result.content ?? "",
          result.expressionIds,
        ),
        expressionIds: (result.expressionIds ?? []).map((id) => id.toString()),
      },
    ],
    author.id,
    false,
  );

  fireAndForgetAll([
    {
      label: "event:MessageUpdate",
      run: () =>
        emitEvent({
          event: "MessageUpdate",
          channel_id: channel.id,
          data: updated,
        }),
    },
    {
      label: "cache:set:message",
      run: () => setCache("message", messageId, updated),
    },
    {
      label: "cache:invalidate:messages",
      run: () => invalidateCache("messages", channel.id),
    },
  ]);

  return updated;
};
