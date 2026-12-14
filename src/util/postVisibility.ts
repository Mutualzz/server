import { postsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode, type APIPost } from "@mutualzz/types";
import { eq, or } from "drizzle-orm";

import { canSeeNsfw } from "./nsfw.ts";

export const isUnpublishedPost = (post: Pick<APIPost, "scheduledFor">) =>
  !!post.scheduledFor && new Date(post.scheduledFor) > new Date();

export const assertPostPublished = (
  post: Pick<APIPost, "scheduledFor" | "authorId">,
  viewerId: string,
) => {
  if (isUnpublishedPost(post) && String(post.authorId) !== String(viewerId))
    throw new HttpException(HttpStatusCode.NotFound, "Post not found");
};

export const nsfwPostFilter = (viewerId: string, canSeeNsfwContent: boolean) =>
  canSeeNsfwContent
    ? undefined
    : or(eq(postsTable.nsfw, false), eq(postsTable.authorId, BigInt(viewerId)));

export const assertPostNsfwVisible = async (
  post: Pick<APIPost, "nsfw" | "authorId">,
  viewerId: string,
) => {
  if (!post.nsfw || String(post.authorId) === String(viewerId)) return;
  if (await canSeeNsfw(viewerId)) return;
  throw new HttpException(HttpStatusCode.NotFound, "Post not found");
};
