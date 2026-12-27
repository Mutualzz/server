import { HeadObjectCommand } from "@aws-sdk/client-s3";
import type { APIAttachment, APIMessageEmbed } from "@mutualzz/types";
import { buildEmbeds } from "../Common.ts";
import { bucketName, s3Client } from "../S3.ts";
import { Snowflake } from "../Snowflake.ts";
import { screenEmbeds } from "./linkPreviewCheck.ts";
import {
  attachmentObjectKey,
  GIF_TYPE,
  holdScannableAttachments,
  queueAttachmentScans,
} from "./scans.ts";

interface UnmarkedPost {
  id: string;
  authorId: string;
  content: string | null;
  attachments?: APIAttachment[] | null;
  embeds?: APIMessageEmbed[] | null;
}

const isUploadedGif = (embed: APIMessageEmbed) =>
  embed.type === "gifv" &&
  !!embed.url &&
  attachmentObjectKey(embed.url) !== null;

const attachmentFromUploadedGif = async (
  embed: APIMessageEmbed,
): Promise<APIAttachment> => {
  const url = embed.url!;
  const head = await s3Client.send(
    new HeadObjectCommand({
      Bucket: bucketName,
      Key: attachmentObjectKey(url)!,
    }),
  );
  return {
    id: Snowflake.generate(),
    filename: embed.title || "image.gif",
    size: head.ContentLength ?? 0,
    contentType: embed.original ? (head.ContentType ?? "image/webp") : GIF_TYPE,
    url,
    ...(embed.spoiler ? { spoiler: true } : {}),
    ...(embed.original ? { animated: true, original: embed.original } : {}),
  };
};

export const holdMediaOfUnmarkedPost = async (post: UnmarkedPost) => {
  const embeds = post.embeds ?? [];
  const uploadedGifs = await Promise.all(
    embeds.filter(isUploadedGif).map(attachmentFromUploadedGif),
  );
  const attachments = holdScannableAttachments([
    ...(post.attachments ?? []),
    ...uploadedGifs,
  ]);
  const linkEmbeds = await screenEmbeds(
    await buildEmbeds(post.content ?? ""),
    false,
  );

  await queueAttachmentScans({
    targetType: "post_attachment",
    targetId: post.id,
    uploaderId: post.authorId,
    attachments,
  });

  return { attachments, embeds: linkEmbeds };
};
