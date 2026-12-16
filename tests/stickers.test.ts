import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import ffmpegPath from "ffmpeg-static";
import sharp from "sharp";
import { HttpException } from "@mutualzz/types";
import { isApng, prepareSticker } from "../src/util/stickers.ts";

const execFileAsync = promisify(execFile);

const animation = async (format: "apng" | "webp" | "gif", seconds = 1) => {
  const codec = {
    apng: ["-plays", "0", "-f", "apng"],
    webp: ["-c:v", "libwebp_anim", "-loop", "0", "-f", "webp"],
    gif: ["-loop", "0", "-f", "gif"],
  }[format];
  const { stdout } = await execFileAsync(
    ffmpegPath!,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=640x320:rate=10:duration=${seconds}`,
      ...codec,
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout;
};

const stillPng = (width: number, height: number) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 200, g: 50, b: 50, alpha: 1 },
    },
  })
    .png()
    .toBuffer();

const describeOutput = async (buffer: Buffer) => {
  const metadata = await sharp(buffer, { animated: true }).metadata();
  return {
    format: metadata.format,
    pages: metadata.pages ?? 1,
    width: metadata.width,
    height: metadata.pageHeight ?? metadata.height,
  };
};

describe("prepareSticker", () => {
  test("detects APNG files", async () => {
    assert.equal(isApng(await animation("apng")), true);
    assert.equal(isApng(await stillPng(10, 10)), false);
  });

  test("shrinks a still PNG to fit 320 and keeps its shape", async () => {
    const { buffer, animated } = await prepareSticker(await stillPng(800, 400));
    assert.equal(animated, false);
    assert.deepEqual(await describeOutput(buffer), {
      format: "png",
      pages: 1,
      width: 320,
      height: 160,
    });
  });

  test("never enlarges small stickers", async () => {
    const { buffer } = await prepareSticker(await stillPng(100, 60));
    const output = await describeOutput(buffer);
    assert.equal(output.width, 100);
    assert.equal(output.height, 60);
  });

  for (const format of ["apng", "webp", "gif"] as const) {
    test(`keeps a ${format} animated and stores it as GIF`, async () => {
      const { buffer, animated } = await prepareSticker(
        await animation(format),
      );
      assert.equal(animated, true);
      const output = await describeOutput(buffer);
      assert.equal(output.format, "gif");
      assert.ok(output.pages > 1, `got ${output.pages} frames`);
      assert.equal(output.width, 320);
      assert.equal(output.height, 160);
    });
  }

  for (const format of ["apng", "webp", "gif"] as const) {
    test(`refuses a ${format} longer than 5 seconds`, async () => {
      await assert.rejects(
        prepareSticker(await animation(format, 6)),
        HttpException,
      );
    });
  }

  test("refuses files that aren't images", async () => {
    await assert.rejects(
      prepareSticker(Buffer.from("not an image at all")),
      HttpException,
    );
  });
});
