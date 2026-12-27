import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import sharp, { type Sharp } from "sharp";
import { generateHash } from "./Common.ts";
import { bucketName, s3Client } from "./S3.ts";

export type SpaceImageKind =
  | "icon"
  | "banner"
  | "inviteBackground"
  | "guideBanner"
  | "guideResource"
  | "eventCover";

export type SpaceColumnImageKind = Exclude<
  SpaceImageKind,
  "guideResource" | "eventCover"
>;

export const SPACE_COLUMN_IMAGE_KINDS: SpaceColumnImageKind[] = [
  "icon",
  "banner",
  "inviteBackground",
  "guideBanner",
];

interface SpaceImageCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SpaceImageFile {
  buffer: Uint8Array;
  mimetype: string;
}

const SPACE_IMAGE_FOLDERS: Record<SpaceImageKind, string> = {
  icon: "icons",
  banner: "banners",
  inviteBackground: "invite-backgrounds",
  guideBanner: "guide-banners",
  guideResource: "guide-resources",
  eventCover: "event-covers",
};

const SPACE_IMAGE_MAX_SIZES: Record<
  Exclude<SpaceImageKind, "icon">,
  { width: number; height: number }
> = {
  banner: { width: 1920, height: 1080 },
  inviteBackground: { width: 1920, height: 1080 },
  guideBanner: { width: 1920, height: 1080 },
  guideResource: { width: 1280, height: 720 },
  eventCover: { width: 1280, height: 720 },
};

const ANIMATED_EXTENSIONS: Record<SpaceImageKind, "gif" | "webp"> = {
  icon: "gif",
  banner: "webp",
  inviteBackground: "webp",
  guideBanner: "webp",
  guideResource: "webp",
  eventCover: "webp",
};

export const spaceImageExtension = (kind: SpaceImageKind, hash: string) =>
  hash.startsWith("a_") ? ANIMATED_EXTENSIONS[kind] : "png";

export const spaceImageKey = (
  kind: SpaceImageKind,
  spaceId: string,
  hash: string,
) =>
  `${SPACE_IMAGE_FOLDERS[kind]}/spaces/${spaceId}/${hash}.${spaceImageExtension(kind, hash)}`;

const isAnimatedUpload = async (kind: SpaceImageKind, file: SpaceImageFile) => {
  if (file.mimetype === "image/gif") return true;
  if (kind === "icon" || file.mimetype !== "image/webp") return false;
  const { pages } = await sharp(file.buffer, { animated: true }).metadata();
  return (pages ?? 1) > 1;
};

const encodeIcon = (
  file: SpaceImageFile,
  animated: boolean,
  crop: SpaceImageCrop | null,
) => {
  let image: Sharp = animated
    ? sharp(file.buffer, { animated: true })
    : sharp(file.buffer).toFormat("png");

  if (crop)
    image = image.extract({
      left: crop.x,
      top: crop.y,
      width: crop.width,
      height: crop.height,
    });

  return image.toBuffer();
};

const encodeWideImage = (
  kind: Exclude<SpaceImageKind, "icon">,
  file: SpaceImageFile,
  animated: boolean,
) => {
  const { width, height } = SPACE_IMAGE_MAX_SIZES[kind];
  const image = sharp(file.buffer, { animated }).resize(width, height, {
    fit: "inside",
    withoutEnlargement: true,
  });

  return animated
    ? image.webp({ quality: 85, loop: 0 }).toBuffer()
    : image.png({ compressionLevel: 9 }).toBuffer();
};

export async function storeSpaceImage(
  kind: SpaceImageKind,
  spaceId: string,
  file: SpaceImageFile,
  crop: SpaceImageCrop | null = null,
) {
  const animated = await isAnimatedUpload(kind, file);
  const buffer =
    kind === "icon"
      ? await encodeIcon(file, animated, crop)
      : await encodeWideImage(kind, file, animated);

  const hash = generateHash(buffer, animated);
  const extension = spaceImageExtension(kind, hash);

  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Body: buffer,
      Key: spaceImageKey(kind, spaceId, hash),
      ContentType: `image/${extension}`,
    }),
  );

  return hash;
}

export async function deleteSpaceImage(
  kind: SpaceImageKind,
  spaceId: string,
  hash: string,
) {
  try {
    await s3Client.send(
      new DeleteObjectCommand({
        Bucket: bucketName,
        Key: spaceImageKey(kind, spaceId, hash),
      }),
    );
  } catch {
    return;
  }
}
