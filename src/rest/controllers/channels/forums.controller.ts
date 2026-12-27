import { deleteCache, invalidateCache } from "@mutualzz/cache";
import { channelFlags } from "@mutualzz/bitfield";
import {
  channelForumSettingsTable,
  channelForumTagsTable,
  channelsTable,
  channelThreadMetadataTable,
  db,
} from "@mutualzz/database";
import {
  type APIForumPostCreated,
  ChannelType,
  ExpressionType,
  FORUM_POST_AUTO_ARCHIVE_MINUTES,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  emitEvent,
  fireAndForgetAll,
  getChannel,
  getExpression,
  requireChannelPermissions,
  Snowflake,
} from "@mutualzz/util";
import { bigintArray } from "@mutualzz/util/bigintArray";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import {
  assertPostTags,
  emitForumUpdate,
  getForumSettingsRow,
  loadForum,
  requireForum,
} from "@mutualzz/util/forums";
import { createMessage } from "@mutualzz/util/messages/createMessage";
import {
  readAttachmentNsfw,
  readAttachmentSpoilers,
} from "@mutualzz/util/messages/attachments";
import {
  assertSlowmodeReady,
  isSlowmodeActiveFor,
  reserveSlowmodeSlot,
} from "@mutualzz/util/messages/slowmode";
import {
  createThreadRows,
  deleteThread,
  emitThreadUpdate,
  loadThread,
} from "@mutualzz/util/threads";
import {
  validateForumBodyUpdate,
  validateForumPostBodyCreate,
  validateMessageBodyPut,
  validateThreadParams,
} from "@mutualzz/validators";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { enforceAutoMod } from "@mutualzz/util/automod/enforce.ts";

const assertReactionEmoji = async (emojiId: string, spaceId: string) => {
  const expression = await getExpression(emojiId);
  if (
    !expression ||
    expression.type !== ExpressionType.Emoji ||
    String(expression.spaceId ?? "") !== String(spaceId)
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Pick an emoji from this space",
      [
        {
          path: "defaultReactionEmoji",
          message: "Pick an emoji from this space",
        },
      ],
    );
};

export default class ForumsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const forum = await requireForum(channelId);
      await requireChannelPermissions({
        channelId: forum.id,
        userId: user.id,
        needed: ["ViewChannel"],
      });

      res.status(HttpStatusCode.Success).json(await loadForum(forum.id));
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const body = validateForumBodyUpdate.parse(req.body);
      const forum = await requireForum(channelId);
      await requireChannelPermissions({
        channelId: forum.id,
        userId: user.id,
        needed: ["ViewChannel", "ManageChannels"],
      });

      if (body.defaultReactionEmoji?.id)
        await assertReactionEmoji(
          body.defaultReactionEmoji.id,
          String(forum.spaceId),
        );

      const tagEmojiIds = (body.tags ?? [])
        .map((tag) => tag.emojiId)
        .filter((emojiId): emojiId is string => !!emojiId);
      for (const emojiId of new Set(tagEmojiIds))
        await assertReactionEmoji(emojiId, String(forum.spaceId));

      const settingsChanges: Partial<
        typeof channelForumSettingsTable.$inferInsert
      > = {};
      if (body.defaultReactionEmoji !== undefined) {
        settingsChanges.defaultReactionEmojiId = body.defaultReactionEmoji?.id
          ? BigInt(body.defaultReactionEmoji.id)
          : null;
        settingsChanges.defaultReactionEmojiName = body.defaultReactionEmoji?.id
          ? null
          : (body.defaultReactionEmoji?.name ?? null);
      }
      if (body.defaultSortOrder !== undefined)
        settingsChanges.defaultSortOrder = body.defaultSortOrder;
      if (body.defaultLayout !== undefined)
        settingsChanges.defaultLayout = body.defaultLayout;
      if (body.defaultThreadRateLimitPerUser !== undefined)
        settingsChanges.defaultThreadRateLimitPerUser =
          body.defaultThreadRateLimitPerUser;

      const currentFlags = BigInt(forum.flags ?? 0);
      const nextFlags =
        body.requireTag === undefined
          ? currentFlags
          : body.requireTag
            ? currentFlags | channelFlags.RequireTag
            : currentFlags & ~channelFlags.RequireTag;
      const flagsChanged = nextFlags !== currentFlags;
      const previousForum = await loadForum(forum.id);

      await db.transaction(async (tx) => {
        if (Object.keys(settingsChanges).length > 0)
          await tx
            .insert(channelForumSettingsTable)
            .values({ channelId: BigInt(forum.id), ...settingsChanges })
            .onConflictDoUpdate({
              target: channelForumSettingsTable.channelId,
              set: settingsChanges,
            });

        if (body.tags) {
          const existingIds = (
            await tx
              .select({ id: channelForumTagsTable.id })
              .from(channelForumTagsTable)
              .where(eq(channelForumTagsTable.channelId, BigInt(forum.id)))
          ).map((row) => row.id.toString());
          const keptIds = new Set(
            body.tags
              .map((tag) => tag.id)
              .filter((tagId): tagId is string => !!tagId)
              .filter((tagId) => existingIds.includes(tagId)),
          );
          const removedIds = existingIds.filter((tagId) => !keptIds.has(tagId));

          if (removedIds.length > 0) {
            await tx
              .delete(channelForumTagsTable)
              .where(inArray(channelForumTagsTable.id, removedIds.map(BigInt)));
            await tx
              .update(channelThreadMetadataTable)
              .set({
                appliedTagIds: sql`coalesce((select array_agg(tag) from unnest(${channelThreadMetadataTable.appliedTagIds}) as tag where tag <> all(${bigintArray(removedIds)})), '{}'::bigint[])`,
              })
              .where(
                and(
                  sql`${channelThreadMetadataTable.appliedTagIds} && ${bigintArray(removedIds)}`,
                  inArray(
                    channelThreadMetadataTable.channelId,
                    tx
                      .select({ id: channelsTable.id })
                      .from(channelsTable)
                      .where(eq(channelsTable.parentId, BigInt(forum.id))),
                  ),
                ),
              );
          }

          for (const [position, tag] of body.tags.entries()) {
            const values = {
              name: tag.name,
              emojiId: tag.emojiId ? BigInt(tag.emojiId) : null,
              emojiName: tag.emojiId ? null : (tag.emojiName ?? null),
              moderated: tag.moderated ?? false,
              position,
            };
            if (tag.id && keptIds.has(tag.id))
              await tx
                .update(channelForumTagsTable)
                .set(values)
                .where(eq(channelForumTagsTable.id, BigInt(tag.id)));
            else
              await tx.insert(channelForumTagsTable).values({
                id: BigInt(Snowflake.generate()),
                channelId: BigInt(forum.id),
                ...values,
              });
          }
        }

        if (flagsChanged)
          await tx
            .update(channelsTable)
            .set({ flags: nextFlags })
            .where(eq(channelsTable.id, BigInt(forum.id)));
      });

      const updatedForum = await emitForumUpdate(forum.id);

      if (forum.spaceId)
        recordSpaceAudit({
          spaceId: forum.spaceId,
          actorId: user.id,
          action: "channel.update",
          targetId: forum.id,
          changes: diffAuditChanges(
            {
              ...previousForum,
              requireTag: (currentFlags & channelFlags.RequireTag) !== 0n,
            },
            {
              ...updatedForum,
              requireTag: (nextFlags & channelFlags.RequireTag) !== 0n,
            },
            [
              "defaultReactionEmojiId",
              "defaultReactionEmojiName",
              "defaultSortOrder",
              "defaultLayout",
              "defaultThreadRateLimitPerUser",
              "tags",
              "requireTag",
            ],
          ),
          metadata: { name: forum.name },
          reason: auditReason(req),
        });

      res.status(HttpStatusCode.Success).json(updatedForum);

      if (flagsChanged) {
        await deleteCache("channel", forum.id);
        const updatedChannel = await getChannel(forum.id);
        fireAndForgetAll([
          {
            label: "event:ChannelUpdate:forum",
            run: () =>
              emitEvent({
                event: "ChannelUpdate",
                channel_id: forum.id,
                data: updatedChannel,
              }),
          },
          {
            label: "cache:invalidate:spaceHydrated",
            run: () => invalidateCache("spaceHydrated", String(forum.spaceId)),
          },
        ]);
      }
    } catch (err) {
      next(err);
    }
  }

  static async createPost(req: Request, res: Response, next: NextFunction) {
    let createdThreadId: string | null = null;
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const { name, appliedTagIds = [] } = validateForumPostBodyCreate.parse(
        req.body,
      );
      const {
        attachmentSpoilers: validatedAttachmentSpoilers = [],
        attachmentNsfw: validatedAttachmentNsfw = [],
        ...messageBody
      } = validateMessageBodyPut.parse(req.body);

      const files: Express.Multer.File[] = Array.isArray(req.files)
        ? req.files
        : [];

      if (!messageBody.content?.trim() && files.length === 0)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "A post needs a message",
          [{ path: "content", message: "A post needs a message" }],
        );

      const forum = await requireForum(channelId);
      const { permissions } = await requireChannelPermissions({
        channelId: forum.id,
        userId: user.id,
        needed: ["ViewChannel", "SendMessages"],
      });
      if (files.length > 0)
        await requireChannelPermissions({
          channelId: forum.id,
          userId: user.id,
          needed: ["AttachFiles"],
        });

      await assertPostTags({
        forum,
        tagIds: appliedTagIds,
        canManageThreads: permissions.has("ManageThreads"),
      });

      const forumSlowmode = await isSlowmodeActiveFor(forum, user.id);
      if (forumSlowmode) await assertSlowmodeReady(forum.id, user.id);

      if (forum.spaceId) {
        await enforceAutoMod({
          spaceId: forum.spaceId,
          author: user,
          source: "forum_post_title",
          content: name,
          channelId: forum.id,
        });
        await enforceAutoMod({
          spaceId: forum.spaceId,
          author: user,
          source: "message",
          content: messageBody.content,
          channelId: forum.id,
        });
      }

      const settings = await getForumSettingsRow(forum.id);
      const threadId = Snowflake.generate();

      const thread = await createThreadRows({
        parent: forum,
        id: BigInt(threadId),
        name,
        type: ChannelType.PublicThread,
        ownerId: user.id,
        autoArchiveMinutes: FORUM_POST_AUTO_ARCHIVE_MINUTES,
        invitable: true,
        rateLimitPerUser: settings?.defaultThreadRateLimitPerUser ?? 0,
        appliedTagIds,
      });
      if (!thread)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create post",
        );
      createdThreadId = threadId;

      await emitThreadUpdate(threadId, "ThreadCreate");

      const { message } = await createMessage({
        ...messageBody,
        author: user,
        channelId: threadId,
        files,
        spoilers: readAttachmentSpoilers(req.body, validatedAttachmentSpoilers),
        nsfwFlags: readAttachmentNsfw(req.body, validatedAttachmentNsfw).slice(
          0,
          files.length,
        ),
        messageId: threadId,
        skipSlowmode: true,
        forumPostStarter: true,
        skipAutoMod: true,
      });
      createdThreadId = null;

      if (forumSlowmode)
        await reserveSlowmodeSlot(forum.id, user.id, forum.rateLimitPerUser);

      const created: APIForumPostCreated = {
        thread: (await loadThread(threadId, user.id)) ?? thread,
        message,
      };
      res.status(HttpStatusCode.Created).json(created);
    } catch (err) {
      if (createdThreadId) {
        const thread = await getChannel(createdThreadId).catch(() => null);
        if (thread) await deleteThread(thread).catch(() => undefined);
      }
      next(err);
    }
  }
}
