import { db, postsTable } from "@mutualzz/database";
import { HttpStatusCode, type APIPost } from "@mutualzz/types";
import {
  assertUserVisible,
  execNormalizedMany,
  filterByBlockedAuthors,
  getBlockedUserIds,
  isSnowflakeIdentifier,
  publicUserColumns,
  resolveUserIdentifier,
} from "@mutualzz/util";
import {
  assertCanViewUserProfile,
  canViewerDmTarget,
} from "@mutualzz/util/privacy.ts";
import { validateLinksResolveBody } from "@mutualzz/validators";
import { inArray } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

async function resolvePosts(viewerId: string, postIds: string[]) {
  if (postIds.length === 0) return [];

  const posts = await execNormalizedMany<APIPost>(
    db.query.postsTable.findMany({
      columns: { id: true, authorId: true, scheduledFor: true },
      with: { author: { columns: publicUserColumns } },
      where: inArray(postsTable.id, postIds.map(BigInt)),
    }),
  );
  const visiblePosts = filterByBlockedAuthors(
    posts,
    await getBlockedUserIds(viewerId),
  );

  return visiblePosts
    .filter(
      (post) =>
        String(post.authorId) === String(viewerId) ||
        !post.scheduledFor ||
        new Date(post.scheduledFor) <= new Date(),
    )
    .map((post) => ({ id: post.id, author: post.author }));
}

async function resolveUser(viewerId: string, identifier: string) {
  try {
    const user = await resolveUserIdentifier(identifier);
    if (!user)
      return isSnowflakeIdentifier(identifier)
        ? { deletedId: identifier }
        : null;

    if (String(viewerId) !== String(user.id))
      await assertUserVisible(viewerId, user.id);
    await assertCanViewUserProfile(viewerId, user.id);

    return {
      user: {
        ...user,
        viewerCanDm: await canViewerDmTarget(viewerId, user.id),
      },
    };
  } catch {
    return null;
  }
}

export default class LinksController {
  static async resolve(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { postIds, usernames } = validateLinksResolveBody.parse(req.body);

      const [posts, resolvedUsers] = await Promise.all([
        resolvePosts(user.id, postIds),
        Promise.all(
          usernames.map((username) => resolveUser(user.id, username)),
        ),
      ]);

      res.status(HttpStatusCode.Success).json({
        posts,
        users: resolvedUsers.flatMap((resolved) => resolved?.user ?? []),
        deletedUserIds: resolvedUsers.flatMap(
          (resolved) => resolved?.deletedId ?? [],
        ),
      });
    } catch (err) {
      next(err);
    }
  }
}
