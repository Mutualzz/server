import { channelFlags } from "@mutualzz/bitfield";
import {
  channelForumSettingsTable,
  channelForumTagsTable,
  db,
  messagesTable,
} from "@mutualzz/database";
import {
  type APIChannel,
  type APIMessage,
  type APIForum,
  type APIForumTag,
  ChannelType,
  ForumLayout,
  ForumSortOrder,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { execNormalizedMany } from "./dbHelpers";
import { getChannel, publicUserColumns } from "./Helpers";
import { hydrateMessagesForResponse } from "./reactions";
import { emitEvent } from "./RabbitMQ";

type ForumTagRow = typeof channelForumTagsTable.$inferSelect;

export const isForumChannel = (channel?: Pick<APIChannel, "type"> | null) =>
  channel?.type === ChannelType.Forum;

export const hasChannelFlag = (
  channel: Pick<APIChannel, "flags">,
  flag: bigint,
) => (BigInt(channel.flags ?? 0) & flag) !== 0n;

export const forumRequiresTag = (channel: Pick<APIChannel, "flags">) =>
  hasChannelFlag(channel, channelFlags.RequireTag);

export const requireForum = async (channelId: string) => {
  const channel = await getChannel(channelId);
  if (!channel || !channel.spaceId || !isForumChannel(channel))
    throw new HttpException(HttpStatusCode.NotFound, "Forum not found");
  return channel;
};

const serializeForumTag = (row: ForumTagRow): APIForumTag => ({
  id: row.id.toString(),
  name: row.name,
  emojiId: row.emojiId?.toString() ?? null,
  emojiName: row.emojiName,
  moderated: row.moderated,
  position: row.position,
});

export const getForumTags = async (channelId: string) =>
  (
    await db
      .select()
      .from(channelForumTagsTable)
      .where(eq(channelForumTagsTable.channelId, BigInt(channelId)))
      .orderBy(
        asc(channelForumTagsTable.position),
        asc(channelForumTagsTable.id),
      )
  ).map(serializeForumTag);

export const getForumSettingsRow = async (channelId: string) =>
  (await db.query.channelForumSettingsTable.findFirst({
    where: eq(channelForumSettingsTable.channelId, BigInt(channelId)),
  })) ?? null;

export const loadForum = async (channelId: string): Promise<APIForum> => {
  const [settings, tags] = await Promise.all([
    getForumSettingsRow(channelId),
    getForumTags(channelId),
  ]);

  return {
    channelId: String(channelId),
    defaultReactionEmojiId:
      settings?.defaultReactionEmojiId?.toString() ?? null,
    defaultReactionEmojiName: settings?.defaultReactionEmojiName ?? null,
    defaultSortOrder:
      settings?.defaultSortOrder === ForumSortOrder.CreationDate
        ? ForumSortOrder.CreationDate
        : ForumSortOrder.LatestActivity,
    defaultLayout:
      settings?.defaultLayout === ForumLayout.Gallery
        ? ForumLayout.Gallery
        : ForumLayout.List,
    defaultThreadRateLimitPerUser: settings?.defaultThreadRateLimitPerUser ?? 0,
    tags,
  };
};

export const assertPostTags = async ({
  forum,
  tagIds,
  previousTagIds = [],
  canManageThreads,
}: {
  forum: APIChannel;
  tagIds: string[];
  previousTagIds?: string[];
  canManageThreads: boolean;
}) => {
  const tags = await getForumTags(String(forum.id));
  const tagsById = new Map(tags.map((tag) => [tag.id, tag]));

  for (const tagId of tagIds) {
    const tag = tagsById.get(tagId);
    if (!tag)
      throw new HttpException(HttpStatusCode.BadRequest, "Unknown tag", [
        { path: "appliedTagIds", message: "Unknown tag" },
      ]);
    if (tag.moderated && !canManageThreads && !previousTagIds.includes(tagId))
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "Only moderators can use this tag",
        [
          {
            path: "appliedTagIds",
            message: "Only moderators can use this tag",
          },
        ],
      );
  }

  if (!canManageThreads) {
    const removedModeratedTag = previousTagIds.some(
      (tagId) => tagsById.get(tagId)?.moderated && !tagIds.includes(tagId),
    );
    if (removedModeratedTag)
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "Only moderators can remove this tag",
        [
          {
            path: "appliedTagIds",
            message: "Only moderators can remove this tag",
          },
        ],
      );
  }

  if (forumRequiresTag(forum) && tags.length > 0 && tagIds.length === 0)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This forum requires a tag",
      [{ path: "appliedTagIds", message: "This forum requires a tag" }],
    );
};

export const emitForumUpdate = async (channelId: string) => {
  const forum = await loadForum(channelId);
  await emitEvent({
    event: "ForumUpdate",
    channel_id: channelId,
    data: forum,
  });
  return forum;
};

export const loadForumFirstMessages = async (
  threadIds: string[],
  viewerUserId: string,
) => {
  if (threadIds.length === 0) return [];
  const rows = await execNormalizedMany<APIMessage>(
    db.query.messagesTable.findMany({
      where: and(
        inArray(messagesTable.id, threadIds.map(BigInt)),
        sql`${messagesTable.id} = ${messagesTable.channelId}`,
      ),
      with: { author: { columns: publicUserColumns } },
    }),
  );
  return hydrateMessagesForResponse(rows ?? [], viewerUserId);
};
