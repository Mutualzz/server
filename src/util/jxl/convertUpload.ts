import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { Logger } from "@mutualzz/logger";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import {
  decodeJxl,
  type DecodedJxl,
  JXL_MAX_PIXELS,
  JxlRejectedError,
} from "./decode.ts";
import { isJxl } from "./header.ts";

export interface OriginalUpload {
  filename: string;
  size: number;
  contentType: string;
  animated: boolean;
  buffer?: Buffer;
  path?: string;
}

declare global {
  /* eslint-disable @typescript-eslint/no-namespace */
  namespace Express {
    namespace Multer {
      interface File {
        original?: OriginalUpload;
      }
    }
  }
  /* eslint-enable @typescript-eslint/no-namespace */
}

export const JXL_TYPE = "image/jxl";

const WEBP_MAX_SIDE = 16_383;
const WEBP_QUALITY = 90;

const logger = new Logger({ tag: "JxlUploads" });

const unreadableImage = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    "This JPEG XL image couldn't be read",
  );

const uploadError = (error: unknown) => {
  if (!(error instanceof JxlRejectedError)) {
    logger.error("JPEG XL decoder failed", error);
    return new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "JPEG XL uploads are temporarily unavailable, try again in a moment",
    );
  }

  logger.warn(error.message);
  if (error.reason === "busy")
    return new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "Too many JPEG XL images are being uploaded, try again in a moment",
    );
  if (error.reason === "too_large")
    return new HttpException(
      HttpStatusCode.BadRequest,
      `JPEG XL images can have up to ${JXL_MAX_PIXELS / 1_000_000} megapixels, counted over all frames`,
    );
  return unreadableImage();
};

const openFrames = ({ animated, frames }: DecodedJxl) =>
  animated ? sharp(frames, { join: { animated: true } }) : sharp(frames[0]);

const fitWebp = async (frame: Buffer) => {
  const { width, height } = await sharp(frame).metadata();
  if (Math.max(width, height) <= WEBP_MAX_SIDE) return frame;
  return sharp(frame)
    .resize(WEBP_MAX_SIDE, WEBP_MAX_SIDE, { fit: "inside" })
    .png()
    .toBuffer();
};

const encodeForDisplay = async (decoded: DecodedJxl) => {
  const frames: Buffer[] = [];
  for (const frame of decoded.frames) frames.push(await fitWebp(frame));

  return openFrames({ ...decoded, frames })
    .webp({
      quality: WEBP_QUALITY,
      ...(decoded.animated ? { delay: decoded.delays, loop: 0 } : {}),
    })
    .toBuffer();
};

const encodeForProcessing = (decoded: DecodedJxl) =>
  decoded.animated
    ? openFrames(decoded).gif({ delay: decoded.delays, loop: 0 }).toBuffer()
    : Promise.resolve(decoded.frames[0]);

const renamed = (filename: string, extension: string) =>
  `${filename.trim().replace(/\.jxl$/i, "") || "image"}.${extension}`;

export const convertJxlUpload = async (
  file: Express.Multer.File,
  head: Buffer,
) => {
  if (!isJxl(head)) {
    if (file.mimetype === JXL_TYPE) throw unreadableImage();
    return false;
  }

  const isAttachment = !file.buffer;
  const source = file.buffer ?? (await readFile(file.path));

  let decoded: DecodedJxl;
  try {
    decoded = await decodeJxl(source);
  } catch (error) {
    throw uploadError(error);
  }

  let converted: Buffer;
  try {
    converted = isAttachment
      ? await encodeForDisplay(decoded)
      : await encodeForProcessing(decoded);
  } catch (error) {
    logger.warn(`Converting a JPEG XL upload failed: ${String(error)}`);
    throw unreadableImage();
  }

  file.original = {
    filename: file.originalname,
    size: file.size,
    contentType: JXL_TYPE,
    animated: decoded.animated,
    ...(isAttachment ? { path: file.path } : { buffer: source }),
  };

  const extension = isAttachment ? "webp" : decoded.animated ? "gif" : "png";
  file.buffer = converted;
  file.mimetype = `image/${extension}`;
  file.originalname = renamed(file.originalname, extension);
  if (isAttachment) file.size = converted.length;
  return true;
};
