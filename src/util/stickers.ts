import ffmpegPath from "ffmpeg-static";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  STICKER_MAX_DIMENSION,
  STICKER_MAX_DURATION_MS,
} from "@mutualzz/validators";

const execFileAsync = promisify(execFile);

const FFMPEG_TIMEOUT_MS = 15_000;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const SUPPORTED_FORMATS = new Set(["png", "gif", "webp"]);

const unreadableSticker = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    "This sticker couldn't be read. Upload a PNG, APNG, GIF or WebP file",
  );

export const isApng = (buffer: Buffer) => {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false;

  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const chunkType = buffer.toString("latin1", offset + 4, offset + 8);
    if (chunkType === "acTL") return true;
    if (chunkType === "IDAT") return false;
    offset += 12 + length;
  }
  return false;
};

export const apngToWebp = async (input: Buffer) => {
  if (!ffmpegPath) throw unreadableSticker();

  const folder = await mkdtemp(path.join(tmpdir(), "mz-sticker-"));
  const inputPath = path.join(folder, "input.apng");

  try {
    await writeFile(inputPath, input);
    const { stdout } = await execFileAsync(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "apng",
        "-i",
        inputPath,
        "-c:v",
        "libwebp_anim",
        "-lossless",
        "1",
        "-loop",
        "0",
        "-f",
        "webp",
        "pipe:1",
      ],
      {
        encoding: "buffer",
        maxBuffer: 32 * 1024 * 1024,
        timeout: FFMPEG_TIMEOUT_MS,
      },
    );
    if (stdout.length === 0) throw unreadableSticker();
    return stdout;
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw unreadableSticker();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

export const prepareSticker = async (input: Uint8Array) => {
  let source = Buffer.from(input);
  if (isApng(source)) source = await apngToWebp(source);

  let pages: number;
  let durationMs = 0;
  try {
    const metadata = await sharp(source, { animated: true }).metadata();
    if (!metadata.format || !SUPPORTED_FORMATS.has(metadata.format))
      throw unreadableSticker();
    pages = metadata.pages ?? 1;
    if (pages > 1)
      durationMs = (metadata.delay ?? []).reduce(
        (total, frameDelay) => total + frameDelay,
        0,
      );
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw unreadableSticker();
  }

  if (durationMs > STICKER_MAX_DURATION_MS)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `Animated stickers can be at most ${STICKER_MAX_DURATION_MS / 1000} seconds long`,
    );

  const animated = pages > 1;
  const resized = sharp(source, { animated }).resize(
    STICKER_MAX_DIMENSION,
    STICKER_MAX_DIMENSION,
    { fit: "inside", withoutEnlargement: true },
  );

  const buffer = animated
    ? await resized.gif({ loop: 0 }).toBuffer()
    : await resized.png({ compressionLevel: 9 }).toBuffer();

  return { buffer, animated };
};
