import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import ffmpegPath from "ffmpeg-static";
import { HttpException } from "@mutualzz/types";
import { prepareSound } from "../src/util/soundboard.ts";

const execFileAsync = promisify(execFile);

const tone = async (seconds: number, format: "mp3" | "ogg") => {
  const codec = format === "mp3" ? "libmp3lame" : "libvorbis";
  const { stdout } = await execFileAsync(
    ffmpegPath!,
    [
      "-hide_banner",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-c:a",
      codec,
      "-f",
      format,
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 },
  );
  return stdout;
};

describe("prepareSound", () => {
  test("turns an MP3 into an MP3 and measures it", async () => {
    const { buffer, durationMs } = await prepareSound(await tone(2, "mp3"));
    assert.ok(buffer.length > 0);
    assert.ok(Math.abs(durationMs - 2000) < 100, `got ${durationMs}`);
  });

  test("turns an Ogg into an MP3", async () => {
    const { buffer, durationMs } = await prepareSound(await tone(1, "ogg"));
    assert.ok(
      buffer.subarray(0, 3).toString("latin1") === "ID3" || buffer[0] === 0xff,
    );
    assert.ok(Math.abs(durationMs - 1000) < 100, `got ${durationMs}`);
  });

  test("refuses sounds longer than 5.2 seconds", async () => {
    await assert.rejects(prepareSound(await tone(7, "mp3")), HttpException);
  });

  test("cuts a longer sound to the chosen part", async () => {
    const { durationMs } = await prepareSound(await tone(10, "mp3"), {
      startMs: 3000,
      endMs: 6000,
    });
    assert.ok(Math.abs(durationMs - 3000) < 100, `got ${durationMs}`);
  });

  test("refuses a chosen part longer than 5.2 seconds", async () => {
    await assert.rejects(
      prepareSound(await tone(10, "mp3"), { startMs: 0, endMs: 7000 }),
      HttpException,
    );
  });

  test("refuses files that aren't MP3 or Ogg", async () => {
    await assert.rejects(
      prepareSound(Buffer.from("definitely not audio")),
      HttpException,
    );
  });
});
