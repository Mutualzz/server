import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import sharp from "sharp";
import { detectMediaType } from "../src/util/contentSafety.ts";
import { decodeJxl, JxlRejectedError } from "../src/util/jxl/decode.ts";
import { readTicksPerSecond } from "../src/util/jxl/header.ts";

const fixture = (name: string) =>
  readFile(new URL(`./fixtures/jxl/${name}.jxl`, import.meta.url));

const isRejectedAs = (reason: JxlRejectedError["reason"]) => (error: unknown) =>
  error instanceof JxlRejectedError && error.reason === reason;

const averageColor = async (image: Buffer) => {
  const { channels } = await sharp(image).stats();
  return channels.map((channel) => Math.round(channel.mean));
};

describe("JXL sniffing", () => {
  test("recognizes bare codestreams and containers", async () => {
    assert.equal(detectMediaType(await fixture("alpha")), "image/jxl");
    assert.equal(
      detectMediaType(await fixture("animated-container")),
      "image/jxl",
    );
  });

  test("leaves JPEG and MP4 alone", () => {
    assert.equal(
      detectMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
      "image/jpeg",
    );
    assert.equal(
      detectMediaType(Buffer.from("\0\0\0\x0cftypisom", "latin1")),
      "video/mp4",
    );
  });
});

describe("JXL tick rate", () => {
  test("reads the rate from codestreams and containers", async () => {
    assert.equal(readTicksPerSecond(await fixture("animated")), 100);
    assert.equal(readTicksPerSecond(await fixture("animated-container")), 100);
    assert.equal(
      readTicksPerSecond(await fixture("animated-1000-ticks")),
      1000,
    );
  });

  test("falls back to 100 on broken headers", () => {
    assert.equal(readTicksPerSecond(Buffer.from([0xff, 0x0a])), 100);
    assert.equal(readTicksPerSecond(Buffer.alloc(0)), 100);
  });
});

describe("JXL decoding", () => {
  test("decodes a still image with transparency to PNG", async () => {
    const { animated, frames } = await decodeJxl(await fixture("alpha"));
    assert.equal(animated, false);
    assert.equal(frames.length, 1);

    const { format, width, height } = await sharp(frames[0]).metadata();
    assert.deepEqual([format, width, height], ["png", 64, 48]);
    const alpha = (await averageColor(frames[0]))[3];
    assert.equal(alpha, 128);
  });

  test("applies the stored rotation", async () => {
    const { frames } = await decodeJxl(await fixture("rotated"));
    const { width, height } = await sharp(frames[0]).metadata();
    assert.deepEqual([width, height], [20, 60]);
  });

  for (const name of ["animated", "animated-container"])
    test(`decodes every frame and its delay (${name})`, async () => {
      const { animated, frames, delays } = await decodeJxl(await fixture(name));
      assert.equal(animated, true);
      assert.deepEqual(delays, [100, 200, 300]);

      const colors = await Promise.all(frames.map(averageColor));
      assert.deepEqual(
        colors.map((color) => color.slice(0, 3)),
        [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ],
      );
    });

  test("uses the file's own tick rate for delays", async () => {
    const { delays } = await decodeJxl(await fixture("animated-1000-ticks"));
    assert.deepEqual(delays, [33, 33, 33]);
  });

  test("refuses images over the pixel limit", async () => {
    await assert.rejects(
      decodeJxl(await fixture("oversized")),
      isRejectedAs("too_large"),
    );
  });

  test("counts every animation frame towards the pixel limit", async () => {
    await assert.rejects(
      decodeJxl(await fixture("animated"), { maxPixels: 64 * 48 * 2 }),
      isRejectedAs("too_large"),
    );
  });

  test("stops at the memory limit", async () => {
    await assert.rejects(
      decodeJxl(await fixture("oversized"), {
        maxPixels: 100_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
      }),
      isRejectedAs("unreadable"),
    );
  });

  test("stops at the time limit", async () => {
    await assert.rejects(
      decodeJxl(await fixture("alpha"), { timeoutMs: 1 }),
      isRejectedAs("timeout"),
    );
  });

  test("refuses truncated and garbage files, then keeps working", async () => {
    const source = await fixture("rotated");
    await assert.rejects(
      decodeJxl(source.subarray(0, source.length / 2)),
      isRejectedAs("unreadable"),
    );
    await assert.rejects(
      decodeJxl(Buffer.from([0xff, 0x0a, 1, 2, 3, 4, 5, 6])),
      isRejectedAs("unreadable"),
    );
    const { frames } = await decodeJxl(await fixture("alpha"));
    assert.equal(frames.length, 1);
  });
});
