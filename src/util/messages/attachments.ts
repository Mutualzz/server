import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { APIAttachment } from "@mutualzz/types";
import { createReadStream } from "node:fs";
import sharp from "sharp";
import { bucketName, s3Client } from "../S3.ts";
import { Snowflake } from "../Snowflake.ts";

const safeFileName = (filename: string) =>
  filename.replace(/[^a-zA-Z0-9._-]/g, "_");

const uploadBody = (file: Express.Multer.File) =>
  file.buffer ?? createReadStream(file.path);

const imageSource = (file: Express.Multer.File) => file.buffer ?? file.path;

const storeOriginal = async (
  {
    filename,
    size,
    contentType,
    path,
  }: NonNullable<Express.Multer.File["original"]>,
  folderId: string,
  attachmentId: string,
): Promise<APIAttachment["original"]> => {
  if (!path) return undefined;

  const key = `attachments/${folderId}/${attachmentId}_original_${safeFileName(filename)}`;
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Body: createReadStream(path),
      ContentLength: size,
      Key: key,
      ContentType: contentType,
    }),
  );
  return {
    filename,
    size,
    contentType,
    url: `${process.env.CDN_URL ?? ""}/${key}`,
  };
};

export const uploadMessageAttachments = (
  folderId: string,
  files: Express.Multer.File[],
  spoilers: boolean[],
  nsfwFlags: boolean[] = [],
): Promise<APIAttachment[]> =>
  Promise.all(
    files.map(async (file, index) => {
      const spoiler = spoilers[index] ?? false;
      const nsfw = nsfwFlags[index] ?? false;
      const attachmentId = Snowflake.generate();
      const originalName =
        typeof file.originalname === "string" ? file.originalname.trim() : "";
      const fallbackExt =
        file.mimetype.split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg") ||
        "bin";
      const safeName = safeFileName(
        originalName || `attachment.${fallbackExt}`,
      );
      const key = `attachments/${folderId}/${attachmentId}_${safeName}`;

      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Body: uploadBody(file),
          ContentLength: file.size,
          Key: key,
          ContentType: file.mimetype,
        }),
      );

      const original = file.original
        ? await storeOriginal(file.original, folderId, attachmentId)
        : undefined;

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
        url: `${cdnBase}/attachments/${folderId}/${attachmentId}_${safeName}`,
        width,
        height,
        spoiler,
        ...(nsfw ? { nsfw } : {}),
        ...(original ? { original } : {}),
        ...(file.original?.animated ? { animated: true } : {}),
      } satisfies APIAttachment;
    }),
  );

const readAttachmentFlags = (
  body: unknown,
  fieldName: string,
  validatedFlags: boolean[],
) => {
  if (validatedFlags.length > 0) return validatedFlags;

  const rawBody = body as Record<string, unknown>;
  const raw = rawBody[`${fieldName}[]`] ?? rawBody[fieldName];
  if (raw == null) return [];

  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((value) => value === true || value === "true");
};

export const readAttachmentSpoilers = (
  body: unknown,
  validatedSpoilers: boolean[],
) => readAttachmentFlags(body, "attachmentSpoilers", validatedSpoilers);

export const readAttachmentNsfw = (body: unknown, validatedNsfw: boolean[]) =>
  readAttachmentFlags(body, "attachmentNsfw", validatedNsfw);
