import { setCache } from "@mutualzz/cache";
import {
  channelsTable,
  channelThreadMembersTable,
  channelThreadMetadataTable,
  db,
  messagesTable,
} from "@mutualzz/database";
import { channelFlags } from "@mutualzz/bitfield";
import {
  type APIChannel,
  type APIThreadList,
  ChannelType,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
} from "@mutualzz/types";
import {
  execNormalized,
  execNormalizedMany,
  getChannel,
  getMember,
  requireChannelPermissions,
  Snowflake,
} from "@mutualzz/util";
import {
  addThreadMember,
  createThreadRows,
  emitThreadUpdate,
  getThreadMetadataRow,
  hydrateThreadRows,
  isThreadMember,
  listThreadMembers,
  loadThread,
  removeThreadMember,
} from "@mutualzz/util/threads";
import { assertPostTags, loadForumFirstMessages } from "@mutualzz/util/forums";
import { bigintArray } from "@mutualzz/util/bigintArray";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import {
  validateThreadBodyCreate,
  validateThreadBodyUpdate,
  validateThreadMemberParams,
  validateThreadParams,
  validateThreadQueryList,
} from "@mutualzz/validators";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { enforceAutoMod } from "@mutualzz/util/automod/enforce.ts";

const DEFAULT_AUTO_ARCHIVE_MINUTES = 1440;

const requireThread = async (channelId: string) => {
  const channel = await getChannel(channelId);
  if (!channel || !isThreadChannelType(channel.type))
    throw new HttpException(HttpStatusCode.NotFound, "Thread not found");
  return channel;
};

const requireThreadParent = async (channelId: string) => {
  const parent = await getChannel(channelId);
  if (!parent || !parent.spaceId)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");
  if (parent.type !== ChannelType.Text)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Threads can only be created in text channels",
    );
  return parent;
};

const requireThreadListParent = async (channelId: string) => {
  const parent = await getChannel(channelId);
  if (!parent || !parent.spaceId)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");
  if (parent.type !== ChannelType.Text && parent.type !== ChannelType.Forum)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This channel has no threads",
    );
  return parent;
};

const isUniqueViolation = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  ((error as { code?: string }).code === "23505" ||
    (error as { cause?: { code?: string } }).cause?.code === "23505");

export default class ThreadsController {
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const body = validateThreadBodyCreate.parse(req.body);

      const parent = await requireThreadParent(channelId);
      const isPrivate = body.private === true && !body.messageId;

      await requireChannelPermissions({
        channelId: parent.id,
        userId: user.id,
        needed: [
          "ViewChannel",
          isPrivate ? "CreatePrivateThreads" : "CreatePublicThreads",
        ],
      });

      if (body.messageId) {
        await requireChannelPermissions({
          channelId: parent.id,
          userId: user.id,
          needed: ["ReadMessageHistory"],
        });

        const starter = await db.query.messagesTable.findFirst({
          columns: { id: true, channelId: true },
          where: eq(messagesTable.id, BigInt(body.messageId)),
        });
        if (!starter || String(starter.channelId) !== String(parent.id))
          throw new HttpException(HttpStatusCode.NotFound, "Message not found");
      }

      if (parent.spaceId)
        await enforceAutoMod({
          spaceId: parent.spaceId,
          author: user,
          source: "thread_name",
          content: body.name,
          channelId: parent.id,
        });

      const thread = await createThreadRows({
        parent,
        id: BigInt(Snowflake.generate()),
        name: body.name,
        type: isPrivate ? ChannelType.PrivateThread : ChannelType.PublicThread,
        ownerId: user.id,
        starterMessageId: body.messageId,
        autoArchiveMinutes:
          body.autoArchiveMinutes ?? DEFAULT_AUTO_ARCHIVE_MINUTES,
        invitable: body.invitable ?? true,
        rateLimitPerUser: body.rateLimitPerUser ?? 0,
      }).catch((error: unknown) => {
        if (isUniqueViolation(error))
          throw new HttpException(
            HttpStatusCode.Conflict,
            "A thread already exists for this message",
          );
        throw error;
      });

      if (!thread)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create thread",
        );

      const created = await loadThread(String(thread.id), user.id);
      res.status(HttpStatusCode.Created).json(created);

      await emitThreadUpdate(String(thread.id), "ThreadCreate");
    } catch (err) {
      next(err);
    }
  }

  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const { archived, before, limit, tagIds } = validateThreadQueryList.parse(
        req.query,
      );

      const parent = await requireThreadListParent(channelId);
      const isForum = parent.type === ChannelType.Forum;
      const { permissions } = await requireChannelPermissions({
        channelId: parent.id,
        userId: user.id,
        needed: ["ViewChannel", "ReadMessageHistory"],
      });
      const canSeeAllPrivate = permissions.has("ManageThreads");

      const joinedPrivate = canSeeAllPrivate
        ? null
        : db
            .select({ channelId: channelThreadMembersTable.channelId })
            .from(channelThreadMembersTable)
            .where(eq(channelThreadMembersTable.userId, BigInt(user.id)));

      const visibility = canSeeAllPrivate
        ? undefined
        : or(
            eq(channelsTable.type, ChannelType.PublicThread),
            inArray(channelsTable.id, joinedPrivate!),
          );

      const rows = await db
        .select({ id: channelsTable.id })
        .from(channelsTable)
        .innerJoin(
          channelThreadMetadataTable,
          eq(channelThreadMetadataTable.channelId, channelsTable.id),
        )
        .where(
          and(
            eq(channelsTable.parentId, BigInt(parent.id)),
            inArray(channelsTable.type, [
              ChannelType.PublicThread,
              ChannelType.PrivateThread,
            ]),
            eq(channelThreadMetadataTable.archived, archived),
            archived && before
              ? lt(channelThreadMetadataTable.archivedAt, new Date(before))
              : undefined,
            isForum && tagIds.length > 0
              ? sql`${channelThreadMetadataTable.appliedTagIds} && ${bigintArray(tagIds)}`
              : undefined,
            visibility,
          ),
        )
        .orderBy(
          archived
            ? desc(channelThreadMetadataTable.archivedAt)
            : desc(channelThreadMetadataTable.lastActivityAt),
        )
        .limit(archived ? limit + 1 : 500);

      const pageRows = archived ? rows.slice(0, limit) : rows;
      const channels = await execNormalizedMany<APIChannel>(
        pageRows.length
          ? db.query.channelsTable.findMany({
              where: inArray(
                channelsTable.id,
                pageRows.map((row) => row.id),
              ),
            })
          : Promise.resolve([]),
      );
      const byId = new Map(
        (channels ?? []).map((channel) => [String(channel.id), channel]),
      );
      const ordered = pageRows
        .map((row) => byId.get(row.id.toString()))
        .filter((channel): channel is APIChannel => !!channel);

      const threadList: APIThreadList = {
        threads: await hydrateThreadRows(ordered, user.id),
        hasMore: archived ? rows.length > limit : false,
      };
      if (isForum)
        threadList.firstMessages = await loadForumFirstMessages(
          ordered.map((thread) => String(thread.id)),
          user.id,
        );

      res.status(HttpStatusCode.Success).json(threadList);
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const body = validateThreadBodyUpdate.parse(req.body);

      const thread = await requireThread(channelId);
      const { permissions } = await requireChannelPermissions({
        channelId: thread.id,
        userId: user.id,
        needed: ["ViewChannel"],
      });
      const metadata = await getThreadMetadataRow(String(thread.id));
      if (!metadata)
        throw new HttpException(HttpStatusCode.NotFound, "Thread not found");

      const canManage = permissions.has("ManageThreads");
      const isOwner = String(metadata.ownerId ?? "") === String(user.id);

      const parent = thread.parentId
        ? await getChannel(String(thread.parentId))
        : null;
      const inForum = parent?.type === ChannelType.Forum;

      if (
        (body.appliedTagIds !== undefined || body.pinned !== undefined) &&
        !inForum
      )
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only forum posts have tags and pins",
        );

      const ownerFields =
        body.name !== undefined ||
        body.archived !== undefined ||
        body.autoArchiveMinutes !== undefined ||
        body.appliedTagIds !== undefined;
      const managerFields =
        body.locked !== undefined ||
        body.rateLimitPerUser !== undefined ||
        body.pinned !== undefined ||
        (body.invitable !== undefined && !isOwner);

      if (
        (ownerFields && !isOwner && !canManage) ||
        (managerFields && !canManage)
      )
        throw new HttpException(HttpStatusCode.Forbidden, "Missing permission");

      if (
        body.name !== undefined &&
        body.name !== thread.name &&
        thread.spaceId
      )
        await enforceAutoMod({
          spaceId: String(thread.spaceId),
          author: user,
          source: inForum ? "forum_post_title" : "thread_name",
          content: body.name,
          channelId: String(thread.id),
          parentChannelId: thread.parentId ? String(thread.parentId) : null,
        });

      if (body.archived === false && metadata.locked && !canManage)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Only moderators can reopen a locked thread",
        );

      if (
        body.invitable !== undefined &&
        thread.type !== ChannelType.PrivateThread
      )
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only private threads can change who can invite",
        );

      if (body.appliedTagIds !== undefined && parent)
        await assertPostTags({
          forum: parent,
          tagIds: body.appliedTagIds,
          previousTagIds: (metadata.appliedTagIds ?? []).map((id) =>
            id.toString(),
          ),
          canManageThreads: canManage,
        });

      const channelChanges: Partial<typeof channelsTable.$inferInsert> = {};
      if (body.name !== undefined) channelChanges.name = body.name;
      if (body.pinned !== undefined) {
        const currentFlags = BigInt(thread.flags ?? 0);
        channelChanges.flags = body.pinned
          ? currentFlags | channelFlags.Pinned
          : currentFlags & ~channelFlags.Pinned;
      }
      if (body.rateLimitPerUser !== undefined)
        channelChanges.rateLimitPerUser = body.rateLimitPerUser;

      const metadataChanges: Partial<
        typeof channelThreadMetadataTable.$inferInsert
      > = {};
      if (body.archived !== undefined && body.archived !== metadata.archived) {
        metadataChanges.archived = body.archived;
        metadataChanges.archivedAt = body.archived ? new Date() : null;
        if (!body.archived) metadataChanges.lastActivityAt = new Date();
      }
      if (body.locked !== undefined) metadataChanges.locked = body.locked;
      if (body.autoArchiveMinutes !== undefined)
        metadataChanges.autoArchiveMinutes = body.autoArchiveMinutes;
      if (body.invitable !== undefined)
        metadataChanges.invitable = body.invitable;
      if (body.appliedTagIds !== undefined)
        metadataChanges.appliedTagIds = body.appliedTagIds.map(BigInt);

      await db.transaction(async (tx) => {
        if (Object.keys(channelChanges).length > 0) {
          const updated = await execNormalized<APIChannel>(
            tx
              .update(channelsTable)
              .set(channelChanges)
              .where(eq(channelsTable.id, BigInt(thread.id)))
              .returning()
              .then((rows) => rows[0]),
          );
          if (updated) await setCache("channel", String(updated.id), updated);
        }
        if (Object.keys(metadataChanges).length > 0)
          await tx
            .update(channelThreadMetadataTable)
            .set(metadataChanges)
            .where(eq(channelThreadMetadataTable.channelId, BigInt(thread.id)));
      });

      if (thread.spaceId && (!isOwner || managerFields))
        recordSpaceAudit({
          spaceId: thread.spaceId,
          actorId: user.id,
          action: "thread.update",
          targetId: thread.id,
          changes: diffAuditChanges(
            {
              name: thread.name,
              archived: metadata.archived,
              locked: metadata.locked,
              autoArchiveMinutes: metadata.autoArchiveMinutes,
              invitable: metadata.invitable,
              rateLimitPerUser: thread.rateLimitPerUser,
              pinned: (BigInt(thread.flags ?? 0) & channelFlags.Pinned) !== 0n,
              appliedTagIds: metadata.appliedTagIds ?? [],
            },
            {
              name: body.name ?? thread.name,
              archived: body.archived ?? metadata.archived,
              locked: body.locked ?? metadata.locked,
              autoArchiveMinutes:
                body.autoArchiveMinutes ?? metadata.autoArchiveMinutes,
              invitable: body.invitable ?? metadata.invitable,
              rateLimitPerUser:
                body.rateLimitPerUser ?? thread.rateLimitPerUser,
              pinned:
                body.pinned ??
                (BigInt(thread.flags ?? 0) & channelFlags.Pinned) !== 0n,
              appliedTagIds: body.appliedTagIds ?? metadata.appliedTagIds ?? [],
            },
          ),
          metadata: { name: body.name ?? thread.name },
          reason: auditReason(req),
        });

      const updated = await loadThread(String(thread.id), user.id);
      res.status(HttpStatusCode.Success).json(updated);

      await emitThreadUpdate(String(thread.id));
    } catch (err) {
      next(err);
    }
  }

  static async getMembers(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateThreadParams.parse(req.params);
      const thread = await requireThread(channelId);
      await requireChannelPermissions({
        channelId: thread.id,
        userId: user.id,
        needed: ["ViewChannel"],
      });

      res
        .status(HttpStatusCode.Success)
        .json(await listThreadMembers(thread.id));
    } catch (err) {
      next(err);
    }
  }

  static async addMember(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const params = validateThreadMemberParams.parse(req.params);
      const thread = await requireThread(params.channelId);
      const targetUserId = params.userId === "@me" ? user.id : params.userId;
      const isSelf = String(targetUserId) === String(user.id);

      const { permissions } = await requireChannelPermissions({
        channelId: thread.id,
        userId: user.id,
        needed: isSelf ? ["ViewChannel"] : ["ViewChannel", "SendMessages"],
      });
      const metadata = await getThreadMetadataRow(String(thread.id));
      if (!metadata)
        throw new HttpException(HttpStatusCode.NotFound, "Thread not found");

      const canManage = permissions.has("ManageThreads");
      if (metadata.locked && !canManage)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This thread is locked",
        );

      if (!isSelf && thread.type === ChannelType.PrivateThread && !canManage) {
        const actorIsMember = await isThreadMember(thread.id, user.id);
        if (!metadata.invitable || !actorIsMember)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "You can't add people to this thread",
          );
      }

      if (!isSelf) {
        if (!thread.spaceId || !(await getMember(thread.spaceId, targetUserId)))
          throw new HttpException(HttpStatusCode.NotFound, "Member not found");
        await requireChannelPermissions({
          channelId: String(thread.parentId),
          userId: targetUserId,
          needed: ["ViewChannel"],
        }).catch(() => {
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "This member can't see the channel",
          );
        });
      }

      await addThreadMember(thread, String(targetUserId));
      res.status(HttpStatusCode.NoContent).send();
    } catch (err) {
      next(err);
    }
  }

  static async removeMember(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const params = validateThreadMemberParams.parse(req.params);
      const thread = await requireThread(params.channelId);
      const targetUserId = params.userId === "@me" ? user.id : params.userId;
      const isSelf = String(targetUserId) === String(user.id);

      if (!isSelf) {
        const { permissions } = await requireChannelPermissions({
          channelId: thread.id,
          userId: user.id,
          needed: ["ViewChannel"],
        });
        const metadata = await getThreadMetadataRow(String(thread.id));
        const isPrivateOwner =
          thread.type === ChannelType.PrivateThread &&
          String(metadata?.ownerId ?? "") === String(user.id);
        if (!permissions.has("ManageThreads") && !isPrivateOwner)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Missing permission",
          );
      }

      await removeThreadMember(thread, String(targetUserId));
      res.status(HttpStatusCode.NoContent).send();
    } catch (err) {
      next(err);
    }
  }
}
