import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  ChannelType,
  ExpressionType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  bucketName,
  generateHash,
  getExpression,
  s3Client,
} from "@mutualzz/util";
import { type imageFileValidator, zMultipartCrop } from "@mutualzz/validators";
import sharp from "sharp";
import type { z } from "zod";

const ICON_CHANNEL_TYPES: number[] = [
  ChannelType.Text,
  ChannelType.Voice,
  ChannelType.Category,
  ChannelType.Forum,
];

interface ChannelIconRequest {
  channelType: number;
  spaceId: string;
  hasImage: boolean;
  iconEmojiId?: string | null;
  iconEmojiName?: string | null;
}

const iconError = (path: string, message: string) =>
  new HttpException(HttpStatusCode.BadRequest, message, [{ path, message }]);

export const assertChannelIcon = async ({
  channelType,
  spaceId,
  hasImage,
  iconEmojiId,
  iconEmojiName,
}: ChannelIconRequest) => {
  const chosenIcons = [hasImage, !!iconEmojiId, !!iconEmojiName].filter(
    Boolean,
  );
  if (chosenIcons.length === 0) return;

  if (!ICON_CHANNEL_TYPES.includes(channelType))
    throw iconError("icon", "This type of channel can't have an icon");

  if (chosenIcons.length > 1) throw iconError("icon", "Pick only one icon");

  if (!iconEmojiId) return;

  const expression = await getExpression(iconEmojiId);
  if (
    !expression ||
    expression.type !== ExpressionType.Emoji ||
    String(expression.spaceId ?? "") !== String(spaceId)
  )
    throw iconError("iconEmojiId", "Pick an emoji from this space");
};

export const storeChannelIcon = async (
  channelId: string | bigint,
  iconFile: z.infer<typeof imageFileValidator>,
  rawCrop: unknown,
) => {
  const isGif = iconFile.mimetype === "image/gif";
  let buffer: Buffer | Uint8Array = iconFile.buffer;

  if (isGif) {
    const crop = zMultipartCrop.optional().parse(rawCrop || undefined);
    if (crop)
      buffer = await sharp(buffer, { animated: true })
        .extract({
          left: crop.x,
          top: crop.y,
          width: crop.width,
          height: crop.height,
        })
        .toBuffer();
  }

  const iconHash = generateHash(buffer, isGif);
  const storedObject = {
    Bucket: bucketName,
    Key: `icons/channels/${channelId}/${iconHash}.${isGif ? "gif" : "png"}`,
  };

  const alreadyStored = await s3Client
    .send(new GetObjectCommand(storedObject))
    .then(({ Body }) => !!Body)
    .catch(() => false);

  if (!alreadyStored)
    await s3Client.send(
      new PutObjectCommand({
        ...storedObject,
        Body: buffer,
        ContentType: isGif ? "image/gif" : "image/png",
      }),
    );

  return iconHash;
};
