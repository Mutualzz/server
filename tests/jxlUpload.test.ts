import type { PutObjectCommand } from "@aws-sdk/client-s3";
import { HttpException, type APIAttachment } from "@mutualzz/types";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { convertJxlUpload } from "../src/util/jxl/convertUpload.ts";
import { decodeJxl, JxlRejectedError } from "../src/util/jxl/decode.ts";
import { uploadMessageAttachments } from "../src/util/messages/attachments.ts";
import { stripNsfwMessageMedia } from "../src/util/nsfwMedia.ts";
import { s3Client } from "../src/util/S3.ts";

const fixturePath = (name: string) =>
  fileURLToPath(new URL(`./fixtures/jxl/${name}.jxl`, import.meta.url));

let folder: string;
before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "mz-jxl-test-"));
});
after(() => rm(folder, { recursive: true, force: true }));

const memoryFile = async (name: string, mimetype = "image/jxl") => {
  const buffer = await readFile(fixturePath(name));
  return {
    fieldname: "file",
    originalname: `${name}.jxl`,
    mimetype,
    buffer,
    size: buffer.length,
  } as Express.Multer.File;
};

const diskFile = async (name: string) => {
  const source = await readFile(fixturePath(name));
  const filePath = path.join(folder, name);
  await copyFile(fixturePath(name), filePath);
  return {
    fieldname: "attachments",
    originalname: `my ${name}.jxl`,
    mimetype: "image/jxl",
    path: filePath,
    size: source.length,
  } as Express.Multer.File;
};

const convert = async (file: Express.Multer.File) =>
  convertJxlUpload(file, file.buffer ?? (await readFile(file.path)));

const failsWith = (status: number) => (error: unknown) =>
  error instanceof HttpException && error.status === status;

describe("converting JXL uploads", () => {
  test("a still becomes a PNG and keeps its uploaded size", async () => {
    const file = await memoryFile("alpha");
    const { size } = file;
    assert.equal(await convert(file), true);
    assert.equal(file.mimetype, "image/png");
    assert.equal(file.originalname, "alpha.png");
    assert.equal(file.size, size);
    const { format, hasAlpha } = await sharp(file.buffer).metadata();
    assert.deepEqual([format, hasAlpha], ["png", true]);
  });

  test("an animation becomes a GIF with the same timing", async () => {
    const file = await memoryFile("animated");
    await convert(file);
    assert.equal(file.mimetype, "image/gif");
    const { format, pages, delay } = await sharp(file.buffer, {
      animated: true,
    }).metadata();
    assert.deepEqual([format, pages, delay], ["gif", 3, [100, 200, 300]]);
  });

  test("a JXL claiming to be a PNG is converted too", async () => {
    const file = await memoryFile("rotated", "image/png");
    assert.equal(await convert(file), true);
    assert.equal((await sharp(file.buffer).metadata()).format, "png");
  });

  test("other images are left alone", async () => {
    const file = {
      ...(await memoryFile("alpha")),
      mimetype: "image/png",
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    } as Express.Multer.File;
    assert.equal(await convert(file), false);
    assert.equal(file.original, undefined);
  });

  test("broken, fake and oversized files are refused", async () => {
    const broken = await memoryFile("rotated");
    broken.buffer = broken.buffer.subarray(0, 300);
    await assert.rejects(convert(broken), failsWith(400));

    const fake = await memoryFile("alpha");
    fake.buffer = Buffer.from("not an image at all");
    await assert.rejects(convert(fake), failsWith(400));

    await assert.rejects(convert(await memoryFile("oversized")), (error) => {
      assert.ok(failsWith(400)(error));
      assert.match((error as Error).message, /30 megapixels/);
      return true;
    });
  });

  test("a flood of decodes is turned away", async () => {
    const source = await readFile(fixturePath("alpha"));
    const results = await Promise.allSettled(
      Array.from({ length: 23 }, () => decodeJxl(source)),
    );
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(refused.length, 2);
    for (const { reason } of refused) {
      assert.ok(reason instanceof JxlRejectedError);
      assert.equal(reason.reason, "busy");
    }
    assert.equal((await decodeJxl(source)).frames.length, 1);
  });
});

describe("JXL attachments", () => {
  const upload = async (name: string) => {
    const file = await diskFile(name);
    const source = await readFile(file.path);
    await convert(file);

    const stored: { key?: string; type?: string; bytes: Buffer }[] = [];
    const send = mock.method(
      s3Client,
      "send",
      async ({ input }: PutObjectCommand) => {
        const chunks: Buffer[] = [];
        const body = input.Body as Buffer | AsyncIterable<Buffer>;
        if (Buffer.isBuffer(body)) chunks.push(body);
        else for await (const chunk of body) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        assert.equal(input.ContentLength, bytes.length);
        stored.push({ key: input.Key, type: input.ContentType, bytes });
      },
    );
    const [attachment] = await uploadMessageAttachments("77", [file], [false]);
    send.mock.restore();
    return { attachment, stored, source };
  };

  test("store a WebP to show and the untouched original", async () => {
    const { attachment, stored, source } = await upload("alpha");
    assert.equal(attachment.contentType, "image/webp");
    assert.equal(attachment.filename, "my alpha.webp");
    assert.deepEqual([attachment.width, attachment.height], [64, 48]);
    assert.equal(attachment.animated, undefined);
    assert.equal(attachment.original?.filename, "my alpha.jxl");
    assert.equal(attachment.original?.contentType, "image/jxl");
    assert.equal(attachment.original?.size, source.length);

    const [display, original] = stored;
    assert.equal(display.type, "image/webp");
    assert.equal((await sharp(display.bytes).metadata()).format, "webp");
    assert.deepEqual(original.bytes, source);
    assert.ok(original.key?.startsWith("attachments/77/"));
    assert.ok(attachment.original?.url.endsWith(`/${original.key}`));
  });

  test("animations keep their frames and timing", async () => {
    const { attachment, stored } = await upload("animated-container");
    assert.equal(attachment.animated, true);
    const { pages, delay } = await sharp(stored[0].bytes, {
      animated: true,
    }).metadata();
    assert.deepEqual([pages, delay], [3, [100, 200, 300]]);
    assert.deepEqual([attachment.width, attachment.height], [64, 48]);
  });

  test("pictures too long for WebP are shrunk to fit", async () => {
    const { attachment } = await upload("very-wide");
    assert.deepEqual([attachment.width, attachment.height], [16_383, 8]);
  });

  test("held files hide the original from other people", () => {
    const attachment: APIAttachment = {
      id: "1",
      filename: "photo.webp",
      size: 1,
      contentType: "image/webp",
      url: "https://cdn.example/attachments/1/photo.webp",
      nsfwStatus: "pending",
      original: {
        filename: "photo.jxl",
        size: 1,
        contentType: "image/jxl",
        url: "https://cdn.example/attachments/1/photo.jxl",
      },
    };
    const message = { authorId: "100", attachments: [attachment], embeds: [] };
    const [seen] = stripNsfwMessageMedia(message, "200").attachments;
    assert.equal(seen.url, "");
    assert.equal(seen.original, undefined);
    assert.deepEqual(stripNsfwMessageMedia(message, "100"), message);
  });
});
