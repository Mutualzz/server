import { HttpException, HttpStatusCode, type APIPost } from "@mutualzz/types";

export const isUnpublishedPost = (post: Pick<APIPost, "scheduledFor">) =>
  !!post.scheduledFor && new Date(post.scheduledFor) > new Date();

export const assertPostPublished = (
  post: Pick<APIPost, "scheduledFor" | "authorId">,
  viewerId: string,
) => {
  if (isUnpublishedPost(post) && String(post.authorId) !== String(viewerId))
    throw new HttpException(HttpStatusCode.NotFound, "Post not found");
};
