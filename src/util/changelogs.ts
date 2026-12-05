import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { changelogsTable } from "@mutualzz/database";
import type { APIChangelog, ChangelogPlatform } from "@mutualzz/types";
import { imageFileValidator } from "@mutualzz/validators";
import sharp, { type Sharp } from "sharp";
import { generateHash } from "./Common";
import { bucketName, s3Client } from "./S3";
import { deleteStoragePrefix } from "./storage";

type ChangelogRow = typeof changelogsTable.$inferSelect;

const CHANGELOG_IMAGE_MAX_EDGE = 2400;

export const toApiChangelog = (row: ChangelogRow): APIChangelog => ({
  id: String(row.id),
  title: row.title,
  body: row.body,
  imageUrl: row.imageUrl ?? null,
  authorId: String(row.authorId),
  desktopVersion: row.desktopVersion ?? null,
  desktopRustVersion: row.desktopRustVersion ?? null,
  mobileVersion: row.mobileVersion ?? null,
  publishedAt: row.publishedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export const changelogVersionFor = (
  row: ChangelogRow,
  platform: ChangelogPlatform,
) =>
  ({
    desktop: row.desktopVersion,
    desktopRust: row.desktopRustVersion,
    mobile: row.mobileVersion,
  })[platform];

const changelogImageFolder = (changelogId: string) =>
  `changelogs/${changelogId}/`;

export async function uploadChangelogImage(
  changelogId: string,
  file: Express.Multer.File,
) {
  const imageFile = imageFileValidator.parse(file);
  const isGif = imageFile.mimetype === "image/gif";

  let imageSharp: Sharp = isGif
    ? sharp(imageFile.buffer, { animated: true })
    : sharp(imageFile.buffer).toFormat("png");

  const metadata = await imageSharp.metadata();
  if (
    (metadata.width ?? 0) > CHANGELOG_IMAGE_MAX_EDGE ||
    (metadata.height ?? 0) > CHANGELOG_IMAGE_MAX_EDGE
  ) {
    imageSharp = imageSharp.resize({
      width: CHANGELOG_IMAGE_MAX_EDGE,
      height: CHANGELOG_IMAGE_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    });
  }

  const buffer = await imageSharp.toBuffer();
  const hash = generateHash(buffer, isGif);
  const key = `${changelogImageFolder(changelogId)}${hash}.${isGif ? "gif" : "png"}`;

  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Body: buffer,
      Key: key,
      ContentType: isGif ? "image/gif" : "image/png",
    }),
  );

  const cdnBase = process.env.CDN_URL?.trim().replace(/\/+$/, "") ?? "";
  return `${cdnBase}/${key}`;
}

export const deleteChangelogImages = (changelogId: string) =>
  deleteStoragePrefix(changelogImageFolder(changelogId));
