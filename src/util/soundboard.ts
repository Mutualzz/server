import ffmpegPath from "ffmpeg-static";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { SOUND_MAX_DURATION_MS } from "@mutualzz/validators";
import { parseDuration } from "./nsfwScan/frames.ts";

const execFileAsync = promisify(execFile);

const FFMPEG_TIMEOUT_MS = 15_000;
const DURATION_TOLERANCE_MS = 250;
const SOUND_BITRATE = "128k";
const SOUND_SAMPLE_RATE = "48000";
const SUPPORTED_INPUT_FORMAT = /Input #0, (mp3|ogg),/;
const OUTPUT_TIME = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g;

export const SOUND_CONTENT_TYPE = "audio/mpeg";
export const SOUND_EXTENSION = "mp3";

const unreadableSound = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    "This sound couldn't be read. Upload an MP3 or Ogg file",
  );

const tooLong = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    `Sounds can be at most ${SOUND_MAX_DURATION_MS / 1000} seconds long`,
  );

const lastOutputSeconds = (stderr: string) => {
  let seconds = 0;
  for (const match of stderr.matchAll(OUTPUT_TIME)) {
    const [, hours, minutes, rest] = match;
    seconds = Number(hours) * 3600 + Number(minutes) * 60 + Number(rest);
  }
  return seconds;
};

export interface SoundTrim {
  startMs?: number;
  endMs?: number;
}

export const prepareSound = async (input: Uint8Array, trim: SoundTrim = {}) => {
  if (!ffmpegPath)
    throw new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "Sound uploads are temporarily unavailable",
    );

  const trimStartMs = trim.startMs ?? 0;
  const isTrimmed = trim.startMs !== undefined || trim.endMs !== undefined;
  const requestedMs =
    trim.endMs !== undefined ? trim.endMs - trimStartMs : SOUND_MAX_DURATION_MS;

  if (requestedMs > SOUND_MAX_DURATION_MS + DURATION_TOLERANCE_MS)
    throw tooLong();

  const clipMs = Math.min(requestedMs, SOUND_MAX_DURATION_MS);

  const folder = await mkdtemp(path.join(tmpdir(), "mz-sound-"));
  const inputPath = path.join(folder, "input");

  try {
    await writeFile(inputPath, input);

    let stdout: Buffer;
    let stderr: string;
    try {
      const result = await execFileAsync(
        ffmpegPath,
        [
          "-hide_banner",
          "-ss",
          String(trimStartMs / 1000),
          "-i",
          inputPath,
          "-t",
          String(clipMs / 1000),
          "-vn",
          "-map_metadata",
          "-1",
          "-c:a",
          "libmp3lame",
          "-b:a",
          SOUND_BITRATE,
          "-ar",
          SOUND_SAMPLE_RATE,
          "-f",
          "mp3",
          "pipe:1",
        ],
        {
          encoding: "buffer",
          maxBuffer: 4 * 1024 * 1024,
          timeout: FFMPEG_TIMEOUT_MS,
        },
      );
      stdout = result.stdout;
      stderr = result.stderr.toString("utf8");
    } catch {
      throw unreadableSound();
    }

    if (!SUPPORTED_INPUT_FORMAT.test(stderr) || stdout.length === 0)
      throw unreadableSound();

    const inputSeconds = parseDuration(stderr);
    if (
      !isTrimmed &&
      inputSeconds * 1000 > SOUND_MAX_DURATION_MS + DURATION_TOLERANCE_MS
    )
      throw tooLong();

    const outputSeconds = lastOutputSeconds(stderr) || inputSeconds;

    return {
      buffer: stdout,
      durationMs: Math.min(
        Math.round(outputSeconds * 1000),
        SOUND_MAX_DURATION_MS,
      ),
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};
