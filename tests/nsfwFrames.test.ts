import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";
import sharp from "sharp";
import {
  imageFrames,
  parseDuration,
  pickByDisplayTime,
  videoFrames,
  videoFrameTimes,
} from "../src/util/nsfwScan/frames.ts";

const execFileAsync = promisify(execFile);

const animatedGif = (frameCount: number) =>
  sharp(
    Buffer.from(
      Array.from(
        { length: 16 * 16 * frameCount * 3 },
        (_slot, index) => Math.floor(index / (16 * 16 * 3)) * 12,
      ),
    ),
    {
      raw: { width: 16, height: 16 * frameCount, channels: 3, pageHeight: 16 },
    },
  )
    .gif({ loop: 0 })
    .toBuffer();

describe("pickByDisplayTime", () => {
  test("keeps every frame when there are few", () => {
    assert.deepEqual(pickByDisplayTime(3, [100, 100, 100], 8), [0, 1, 2]);
  });

  test("spreads picks across the animation", () => {
    const picked = pickByDisplayTime(100, undefined, 8);
    assert.equal(picked.length, 8);
    assert.ok(picked[0] < 13);
    assert.ok(picked[7] > 87);
  });

  test("always picks a frame that stays on screen for long", () => {
    const delays = Array.from({ length: 40 }, () => 50);
    delays[17] = 10_000;
    assert.ok(pickByDisplayTime(40, delays, 8).includes(17));
  });

  test("treats tiny delays like browsers do", () => {
    const delays = [0, 0, 0, 0, 1000];
    assert.ok(pickByDisplayTime(5, delays, 8).includes(4));
  });
});

describe("parseDuration", () => {
  test("reads ffmpeg's duration line", () => {
    assert.equal(
      parseDuration(
        "  Duration: 01:02:03.50, start: 0.000000, bitrate: 1 kb/s",
      ),
      3723.5,
    );
  });

  test("returns 0 when there is no duration", () => {
    assert.equal(parseDuration("Duration: N/A, bitrate: N/A"), 0);
  });
});

describe("videoFrameTimes", () => {
  test("takes the first frame when the duration is unknown", () => {
    assert.deepEqual(videoFrameTimes(0), [0]);
  });

  test("takes one frame every two seconds for short videos", () => {
    const times = videoFrameTimes(10);
    assert.equal(times.length, 5);
    assert.ok(times.every((seconds) => seconds > 0 && seconds < 10));
  });

  test("caps long videos at 16 frames", () => {
    const times = videoFrameTimes(3600);
    assert.equal(times.length, 16);
    assert.ok(times[15] < 3600);
  });
});

describe("imageFrames", () => {
  test("returns a still image as is", async () => {
    const still = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#ffffff" },
    })
      .png()
      .toBuffer();
    const frames = await imageFrames(still);
    assert.equal(frames.length, 1);
    assert.equal(frames[0], still);
  });

  test("picks up to 8 frames from an animation", async () => {
    const gif = await animatedGif(20);
    const frames = await imageFrames(gif);
    assert.equal(frames.length, 8);
    const metadata = await sharp(frames[0]).metadata();
    assert.equal(metadata.height, 16);
  });
});

describe("videoFrames", () => {
  test("reads frames from a video", { skip: !ffmpegPath }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "mz-frames-test-"));
    try {
      const videoPath = path.join(directory, "clip.mp4");
      await execFileAsync(ffmpegPath!, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=6:size=320x240:rate=10",
        "-pix_fmt",
        "yuv420p",
        videoPath,
      ]);

      const frames: Buffer[] = [];
      for await (const frame of videoFrames(videoPath)) frames.push(frame);

      assert.equal(frames.length, 3);
      const metadata = await sharp(frames[0]).metadata();
      assert.equal(metadata.format, "png");
      assert.equal(metadata.width, 320);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
