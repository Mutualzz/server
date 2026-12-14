import ffmpegPath from "ffmpeg-static";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";

const execFileAsync = promisify(execFile);

export const MAX_IMAGE_FRAMES = 8;
export const MAX_QUEUED_IMAGE_FRAMES = 16;
const MAX_VIDEO_FRAMES = 16;
const VIDEO_FRAME_SPACING_SECONDS = 2;
const VIDEO_FRAME_MAX_SIZE = 896;
const FFMPEG_TIMEOUT_MS = 30_000;
const FRAME_MAX_BYTES = 32 * 1024 * 1024;
const BROWSER_MIN_DELAY_MS = 10;
const BROWSER_DEFAULT_DELAY_MS = 100;

export class FrameToolMissingError extends Error {}

export const isVideoType = (contentType: string) =>
  contentType.startsWith("video/");

const displayedDelay = (delayMs: number | undefined) =>
  delayMs === undefined || delayMs <= BROWSER_MIN_DELAY_MS
    ? BROWSER_DEFAULT_DELAY_MS
    : delayMs;

export const pickByDisplayTime = (
  pageCount: number,
  delays: number[] | undefined,
  maximum: number,
) => {
  const durations = Array.from({ length: pageCount }, (_slot, page) =>
    displayedDelay(delays?.[page]),
  );
  const total = durations.reduce((sum, duration) => sum + duration, 0);
  const picked = new Set<number>();

  for (let sample = 0; sample < maximum; sample++) {
    const sampleTime = (total * (sample + 0.5)) / maximum;
    let elapsed = 0;
    for (let page = 0; page < pageCount; page++) {
      elapsed += durations[page];
      if (sampleTime < elapsed) {
        picked.add(page);
        break;
      }
    }
  }

  return [...picked];
};

export const imageFrames = async (
  buffer: Buffer,
  maximum = MAX_IMAGE_FRAMES,
): Promise<Buffer[]> => {
  const { pages = 1, delay } = await sharp(buffer, {
    animated: true,
  }).metadata();
  if (pages <= 1) return [buffer];

  return Promise.all(
    pickByDisplayTime(pages, delay, maximum).map((page) =>
      sharp(buffer, { page, pages: 1 }).png().toBuffer(),
    ),
  );
};

const requireFfmpeg = () => {
  if (!ffmpegPath) throw new FrameToolMissingError("ffmpeg is not available");
  return ffmpegPath;
};

export const parseDuration = (ffmpegOutput: string) => {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(ffmpegOutput);
  if (!match) return 0;
  const [, hours, minutes, seconds] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
};

const videoDuration = async (filePath: string) => {
  try {
    const { stderr } = await execFileAsync(
      requireFfmpeg(),
      ["-hide_banner", "-i", filePath],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
    return parseDuration(stderr);
  } catch (error) {
    if (error instanceof FrameToolMissingError) throw error;
    const stderr = (error as { stderr?: unknown }).stderr;
    return typeof stderr === "string" ? parseDuration(stderr) : 0;
  }
};

export const videoFrameTimes = (durationSeconds: number) => {
  if (!(durationSeconds > 0)) return [0];
  const count = Math.min(
    MAX_VIDEO_FRAMES,
    Math.max(1, Math.floor(durationSeconds / VIDEO_FRAME_SPACING_SECONDS)),
  );
  return Array.from(
    { length: count },
    (_slot, index) => (durationSeconds * (index + 0.5)) / count,
  );
};

const videoFrameAt = async (filePath: string, seconds: number) => {
  const { stdout } = await execFileAsync(
    requireFfmpeg(),
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      seconds.toFixed(3),
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      `scale='min(${VIDEO_FRAME_MAX_SIZE},iw)':'min(${VIDEO_FRAME_MAX_SIZE},ih)':force_original_aspect_ratio=decrease`,
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-",
    ],
    {
      encoding: "buffer",
      maxBuffer: FRAME_MAX_BYTES,
      timeout: FFMPEG_TIMEOUT_MS,
    },
  );
  return stdout.length > 0 ? stdout : null;
};

export async function* videoFrames(filePath: string) {
  const times = videoFrameTimes(await videoDuration(filePath));
  let produced = 0;

  for (const seconds of times) {
    const frame = await videoFrameAt(filePath, seconds).catch(() => null);
    if (!frame) continue;
    produced++;
    yield frame;
  }

  if (produced === 0) throw new Error("No frames could be read from the video");
}
