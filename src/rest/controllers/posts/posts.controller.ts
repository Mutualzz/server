import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  deleteCache,
  getCache,
  invalidateCache,
  setCache,
} from "@mutualzz/cache";
import {
  db,
  postCommentsTable,
  postLikesTable,
  postSavesTable,
  postSharesTable,
  postsTable,
  toPublicUser,
} from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APIAttachment,
  type APIPost,
} from "@mutualzz/types";
import {
  attachEngagementToPosts,
  attachExpressionsToPosts,
  attachHashtagsToPosts,
  buildEmbeds,
  bucketName,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  filterByBlockedAuthors,
  fireAndForgetAll,
  getBlockedUserIds,
  getFriendIds,
  isBlockedBetween,
  publicUserColumns,
  requireNotRestricted,
  resolveExpressions,
  s3Client,
  sanitizeContent,
  Snowflake,
  syncPostHashtags,
} from "@mutualzz/util";
import { imageSource, uploadBody } from "@mutualzz/util/messages/attachments";
import {
  postsFeedQuery,
  postsForYouQuery,
  postsScheduledQuery,
  validatePostBodyPatch,
  validatePostBodyPut,
  validatePostParams,
} from "@mutualzz/validators";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { assertCanMarkNsfw, canSeeNsfw } from "@mutualzz/util/nsfw";
import { screenEmbeds } from "@mutualzz/util/nsfwScan/linkPreviewCheck";
import { holdMediaOfUnmarkedPost } from "@mutualzz/util/nsfwScan/postUnmark";
import {
  prepareUploadedMedia,
  queueAttachmentScans,
} from "@mutualzz/util/nsfwScan/scans";
import {
  assertPostNsfwVisible,
  isUnpublishedPost,
  nsfwPostFilter,
} from "@mutualzz/util/postVisibility";
import type { NextFunction, Request, Response } from "express";
import sharp from "sharp";

const MAX_SCHEDULE_MS = 90 * 24 * 60 * 60 * 1000;

function parseScheduledFor(raw: string): Date {
  const date = new Date(raw);

  if (isNaN(date.getTime()))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Invalid scheduled date",
    );

  if (date.getTime() <= Date.now())
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Scheduled date must be in the future",
    );

  if (date.getTime() > Date.now() + MAX_SCHEDULE_MS)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Cannot schedule a post more than 90 days ahead",
    );

  return date;
}

function publishedFilter() {
  return or(
    isNull(postsTable.scheduledFor),
    lte(postsTable.scheduledFor, new Date()),
  );
}

const engagementCount = (
  table:
    | typeof postLikesTable
    | typeof postCommentsTable
    | typeof postSharesTable,
) =>
  sql<number>`(select count(*)::int from ${table} where ${table}."postId" = ${postsTable}."id")`;

export default class PostsController {
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      requireNotRestricted(user);

      const {
        content,
        scheduledFor,
        nsfw = false,
        expressionIds = [],
      } = validatePostBodyPut.parse(req.body);

      if (nsfw) await assertCanMarkNsfw(user.id);

      const uploadedFiles: Express.Multer.File[] = Array.isArray(req.files)
        ? req.files
        : [];

      if (!content && uploadedFiles.length === 0 && expressionIds.length === 0)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Post must have content, stickers, or attachments",
        );

      const scheduledForDate = scheduledFor
        ? parseScheduledFor(scheduledFor)
        : undefined;

      const postId = BigInt(Snowflake.generate());

      const allUploaded: APIAttachment[] = await Promise.all(
        uploadedFiles.map(async (file) => {
          const attachmentId = Snowflake.generate();
          const originalName =
            typeof file.originalname === "string"
              ? file.originalname.trim()
              : "";
          const fallbackExt =
            file.mimetype
              .split("/")[1]
              ?.split(";")[0]
              ?.replace("jpeg", "jpg") || "bin";
          const safeName = (
            originalName || `attachment.${fallbackExt}`
          ).replace(/[^a-zA-Z0-9._-]/g, "_");
          const key = `attachments/${postId}/${attachmentId}_${safeName}`;

          await s3Client.send(
            new PutObjectCommand({
              Bucket: bucketName,
              Body: uploadBody(file),
              ContentLength: file.size,
              Key: key,
              ContentType: file.mimetype,
            }),
          );

          let width: number | undefined;
          let height: number | undefined;
          if (file.mimetype.startsWith("image/")) {
            try {
              const meta = await sharp(imageSource(file)).metadata();
              width = meta.width;
              height = meta.height;
            } catch {
              // ignore dimension errors
            }
          }

          const cdnBase = process.env.CDN_URL ?? "";
          return {
            id: attachmentId,
            filename: originalName || `attachment.${fallbackExt}`,
            size: file.size,
            contentType: file.mimetype,
            url: `${cdnBase}/${key}`,
            width,
            height,
          } satisfies APIAttachment;
        }),
      );

      const { attachments, gifEmbeds } = prepareUploadedMedia(
        allUploaded,
        !nsfw,
      );

      const sanitizedContent = content
        ? await sanitizeContent(content, null, user.id, false)
        : null;

      const contentEmbeds = await screenEmbeds(
        await buildEmbeds(sanitizedContent || ""),
        nsfw,
      );
      const embeds = [...contentEmbeds, ...gifEmbeds];

      const validatedExpressionIds = [...new Set(expressionIds)].map((id) =>
        BigInt(id),
      );

      await queueAttachmentScans({
        targetType: "post_attachment",
        targetId: postId.toString(),
        uploaderId: user.id,
        attachments,
      });

      const newPost = await execNormalized<APIPost>(
        db
          .insert(postsTable)
          .values({
            id: postId,
            authorId: BigInt(user.id),
            content: sanitizedContent,
            attachments,
            embeds,
            expressionIds: validatedExpressionIds,
            scheduledFor: scheduledForDate,
            nsfw,
          })
          .returning()
          .then((r) => (r.length > 0 ? r[0] : null)),
      );

      if (!newPost)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create post",
        );

      const [hashtags, expressions] = await Promise.all([
        syncPostHashtags(postId, sanitizedContent),
        resolveExpressions(sanitizedContent, newPost.expressionIds),
      ]);

      const post: APIPost = {
        ...newPost,
        author: toPublicUser(user),
        attachments,
        hashtags,
        expressions,
        likeCount: 0,
        saveCount: 0,
        shareCount: 0,
        commentCount: 0,
        liked: false,
        saved: false,
        shared: false,
      };

      res.status(HttpStatusCode.Created).json(post);

      fireAndForgetAll([
        {
          label: "event:PostCreate",
          run: async () => {
            if (isUnpublishedPost(post)) return;

            const friendIds = await getFriendIds(user.id);

            await Promise.all(
              [user.id, ...friendIds].map((id) =>
                emitEvent({
                  event: "PostCreate",
                  user_id: id,
                  data: post,
                }),
              ),
            );
          },
        },
        {
          label: "cache:set:post",
          run: () => setCache("post", post.id, post),
        },
        {
          label: "cache:invalidate:posts",
          run: () => invalidateCache("posts", user.id),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { postId } = validatePostParams.parse(req.params);

      let post = await getCache("post", postId);
      if (!post) {
        const fetched = await execNormalized<APIPost>(
          db.query.postsTable.findFirst({
            with: {
              author: { columns: publicUserColumns },
            },
            where: eq(postsTable.id, BigInt(postId)),
          }),
        );

        if (!fetched)
          throw new HttpException(HttpStatusCode.NotFound, "Post not found");

        const [withHashtags] = await attachHashtagsToPosts([fetched]);
        post = withHashtags;

        void setCache("post", postId, post);
      }

      if (isUnpublishedPost(post) && BigInt(post.authorId) !== BigInt(user.id))
        throw new HttpException(HttpStatusCode.NotFound, "Post not found");

      if (
        BigInt(post.authorId) !== BigInt(user.id) &&
        (await isBlockedBetween(user.id, post.authorId.toString()))
      )
        throw new HttpException(HttpStatusCode.NotFound, "Post not found");

      await assertPostNsfwVisible(post, user.id);

      const [engaged] = await attachEngagementToPosts([post], user.id);
      const [hydrated] = await attachExpressionsToPosts([engaged]);

      res.status(HttpStatusCode.Success).json(hydrated);
    } catch (err) {
      next(err);
    }
  }

  static async getFriendsFeed(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { before, after, limit } = postsFeedQuery.parse(req.query);

      const friendIds = await getFriendIds(user.id);
      const authorIds = [BigInt(user.id), ...friendIds.map((id) => BigInt(id))];
      const nsfwFilter = nsfwPostFilter(user.id, await canSeeNsfw(user.id));
      const blockedIds = await getBlockedUserIds(user.id);

      let posts: APIPost[];

      if (before) {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.authorId, authorIds),
              lt(postsTable.id, BigInt(before)),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: desc(postsTable.createdAt),
            limit,
          }),
        );
      } else if (after) {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.authorId, authorIds),
              gte(postsTable.id, BigInt(after)),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: asc(postsTable.createdAt),
            limit,
          }),
        );
      } else {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.authorId, authorIds),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: desc(postsTable.createdAt),
            limit,
          }),
        );
      }

      const withHashtags = await attachHashtagsToPosts(
        filterByBlockedAuthors(posts, blockedIds),
      );
      const engaged = await attachEngagementToPosts(withHashtags, user.id);
      const hydrated = await attachExpressionsToPosts(engaged);

      res.status(HttpStatusCode.Success).json(hydrated);
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { postId } = validatePostParams.parse(req.params);

      let post = await getCache("post", postId);
      if (!post)
        post = await execNormalized<APIPost>(
          db.query.postsTable.findFirst({
            with: { author: { columns: publicUserColumns } },
            where: eq(postsTable.id, BigInt(postId)),
          }),
        );

      if (!post)
        throw new HttpException(HttpStatusCode.NotFound, "Post not found");

      if (BigInt(post.authorId) !== BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You can only edit your own posts",
        );

      const { content, scheduledFor, nsfw } = validatePostBodyPatch.parse(
        req.body,
      );

      if (nsfw && !post.nsfw) await assertCanMarkNsfw(user.id);
      if (nsfw === false && post.nsfwDetected)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This post was marked NSFW by the safety filter or Mutualzz staff. Only staff can change that",
        );

      const finalContent = content !== undefined ? content : post.content;
      const hasAttachments = (post.attachments?.length ?? 0) > 0;
      if (!finalContent && !hasAttachments)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Post must have content or attachments",
        );

      const sanitizedContent =
        content !== undefined
          ? content
            ? await sanitizeContent(content, null, user.id, false)
            : null
          : undefined;

      const wasScheduled = isUnpublishedPost(post);

      const unmarkedMedia =
        nsfw === false && post.nsfw
          ? await holdMediaOfUnmarkedPost({
              id: post.id,
              authorId: String(post.authorId),
              content:
                sanitizedContent !== undefined
                  ? sanitizedContent
                  : post.content,
              attachments: post.attachments,
              embeds: post.embeds,
            })
          : null;

      const scheduledForUpdate: Date | null | undefined =
        scheduledFor !== undefined
          ? scheduledFor === null
            ? null
            : parseScheduledFor(scheduledFor)
          : undefined;

      const willBeScheduled =
        scheduledForUpdate !== undefined
          ? !!scheduledForUpdate && scheduledForUpdate.getTime() > Date.now()
          : wasScheduled;

      const result = await execNormalized<APIPost>(
        db
          .update(postsTable)
          .set({
            ...(sanitizedContent !== undefined
              ? { content: sanitizedContent }
              : {}),
            ...(scheduledForUpdate !== undefined
              ? { scheduledFor: scheduledForUpdate }
              : {}),
            ...(nsfw !== undefined ? { nsfw } : {}),
            ...(unmarkedMedia ?? {}),
          })
          .where(eq(postsTable.id, BigInt(postId)))
          .returning()
          .then((r) => (r.length > 0 ? r[0] : null)),
      );

      if (!result)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update post",
        );

      const [hashtags, expressions] = await Promise.all([
        syncPostHashtags(BigInt(postId), result.content),
        resolveExpressions(result.content ?? null, result.expressionIds),
      ]);

      const updatedPost: APIPost = {
        ...result,
        author: post.author,
        hashtags,
        expressions,
      };

      const [hydrated] = await attachEngagementToPosts([updatedPost], user.id);

      res.status(HttpStatusCode.Success).json(hydrated);

      const nowLive = wasScheduled && !willBeScheduled;

      fireAndForgetAll([
        {
          label: nowLive ? "event:PostCreate" : "event:PostUpdate",
          run: async () => {
            if (willBeScheduled) return;

            const friendIds = await getFriendIds(user.id);

            await Promise.all(
              [user.id, ...friendIds].map((id) =>
                emitEvent({
                  event: nowLive ? "PostCreate" : "PostUpdate",
                  user_id: id,
                  data: updatedPost,
                }),
              ),
            );
          },
        },
        {
          label: "cache:set:post",
          run: () => setCache("post", updatedPost.id, updatedPost),
        },
        {
          label: "cache:invalidate:posts",
          run: () => invalidateCache("posts", user.id),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { postId } = validatePostParams.parse(req.params);

      const post = await execNormalized<APIPost>(
        db.query.postsTable.findFirst({
          where: eq(postsTable.id, BigInt(postId)),
        }),
      );

      if (!post)
        throw new HttpException(HttpStatusCode.NotFound, "Post not found");

      if (BigInt(post.authorId) !== BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You can only delete your own posts",
        );

      await db.delete(postsTable).where(eq(postsTable.id, BigInt(postId)));

      res.status(HttpStatusCode.Success).json({ id: post.id });

      fireAndForgetAll([
        {
          label: "event:PostDelete",
          run: async () => {
            const notifyIds = isUnpublishedPost(post)
              ? [user.id]
              : [user.id, ...(await getFriendIds(user.id))];

            await Promise.all(
              notifyIds.map((id) =>
                emitEvent({
                  event: "PostDelete",
                  user_id: id,
                  data: { id: post.id },
                }),
              ),
            );
          },
        },
        {
          label: "cache:delete:post",
          run: () => deleteCache("post", postId),
        },
        {
          label: "cache:invalidate:posts",
          run: () => invalidateCache("posts", user.id),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async getForYouFeed(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { page, limit } = postsForYouQuery.parse(req.query);

      const windowStart = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const nsfwFilter = nsfwPostFilter(user.id, await canSeeNsfw(user.id));

      const [candidates, friendIds, blockedIds] = await Promise.all([
        db
          .select({
            id: postsTable.id,
            authorId: postsTable.authorId,
            createdAt: postsTable.createdAt,
            likeCount: engagementCount(postLikesTable),
            commentCount: engagementCount(postCommentsTable),
            shareCount: engagementCount(postSharesTable),
          })
          .from(postsTable)
          .where(
            and(
              gte(postsTable.createdAt, windowStart),
              publishedFilter(),
              nsfwFilter,
            ),
          )
          .orderBy(desc(postsTable.createdAt))
          .limit(500),
        getFriendIds(user.id),
        getBlockedUserIds(user.id),
      ]);

      const friendSet = new Set(friendIds);
      const now = Date.now();

      const scored = candidates
        .filter(({ authorId }) => !blockedIds.has(authorId.toString()))
        .map((post) => {
          const hoursSinceCreated = Math.max(
            0,
            (now - post.createdAt.getTime()) / (1000 * 60 * 60),
          );

          const engagementWeight =
            1 +
            post.likeCount * 1 +
            post.commentCount * 1.5 +
            post.shareCount * 2.5;

          const decay = 1 / (hoursSinceCreated + 2) ** 1.5;
          const friendBoost = friendSet.has(post.authorId.toString()) ? 1.5 : 1;

          return { id: post.id, score: engagementWeight * decay * friendBoost };
        });

      scored.sort((first, second) => second.score - first.score);

      const start = (page - 1) * limit;
      const pageIds = scored.slice(start, start + limit).map(({ id }) => id);

      if (pageIds.length === 0) {
        res.status(HttpStatusCode.Success).json([]);
        return;
      }

      const posts = await execNormalizedMany<APIPost>(
        db.query.postsTable.findMany({
          with: { author: { columns: publicUserColumns } },
          where: inArray(postsTable.id, pageIds),
        }),
      );
      const postsById = new Map(posts.map((post) => [String(post.id), post]));
      const pagePosts = pageIds.flatMap(
        (id) => postsById.get(id.toString()) ?? [],
      );

      const withHashtags = await attachHashtagsToPosts(pagePosts);
      const engaged = await attachEngagementToPosts(withHashtags, user.id);
      const hydrated = await attachExpressionsToPosts(engaged);

      res.status(HttpStatusCode.Success).json(hydrated);
    } catch (err) {
      next(err);
    }
  }

  static async getSavedFeed(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { before, after, limit } = postsFeedQuery.parse(req.query);

      const savedRows = await db
        .select({ postId: postSavesTable.postId })
        .from(postSavesTable)
        .where(eq(postSavesTable.userId, BigInt(user.id)));

      const savedPostIds = savedRows.map((row) => row.postId);
      const blockedIds = await getBlockedUserIds(user.id);
      const nsfwFilter = nsfwPostFilter(user.id, await canSeeNsfw(user.id));

      if (savedPostIds.length === 0) {
        res.status(HttpStatusCode.Success).json([]);
        return;
      }

      let posts: APIPost[];

      if (before) {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.id, savedPostIds),
              lt(postsTable.id, BigInt(before)),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: desc(postsTable.createdAt),
            limit,
          }),
        );
      } else if (after) {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.id, savedPostIds),
              gte(postsTable.id, BigInt(after)),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: asc(postsTable.createdAt),
            limit,
          }),
        );
      } else {
        posts = await execNormalizedMany<APIPost>(
          db.query.postsTable.findMany({
            with: { author: { columns: publicUserColumns } },
            where: and(
              inArray(postsTable.id, savedPostIds),
              publishedFilter(),
              nsfwFilter,
            ),
            orderBy: desc(postsTable.createdAt),
            limit,
          }),
        );
      }

      const withHashtags = await attachHashtagsToPosts(
        filterByBlockedAuthors(posts, blockedIds),
      );
      const engaged = await attachEngagementToPosts(withHashtags, user.id);
      const hydrated = await attachExpressionsToPosts(engaged);

      res.status(HttpStatusCode.Success).json(hydrated);
    } catch (err) {
      next(err);
    }
  }

  static async getScheduledFeed(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;

      const { limit } = postsScheduledQuery.parse(req.query);

      const posts = await execNormalizedMany<APIPost>(
        db.query.postsTable.findMany({
          where: and(
            eq(postsTable.authorId, BigInt(user.id)),
            gte(postsTable.scheduledFor, new Date()),
          ),
          orderBy: asc(postsTable.scheduledFor),
          limit,
        }),
      );

      const withHashtags = await attachHashtagsToPosts(posts);
      const hydrated = await attachExpressionsToPosts(withHashtags);

      res.status(HttpStatusCode.Success).json(hydrated);
    } catch (err) {
      next(err);
    }
  }
}
