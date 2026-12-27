import type { APIAttachment, APIMessageEmbed } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import type * as RestModule from "../../src/rest/Server.ts";
import type * as ReviewModule from "../../src/util/nsfwScan/review.ts";
import type * as ScansModule from "../../src/util/nsfwScan/scans.ts";
import type * as QuarantineModule from "../../src/util/quarantineCrypto.ts";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const CDN_URL = "https://cdn.example";
const DISPLAY_KEY = "attachments/5000/1_photo.webp";
const ORIGINAL_KEY = "attachments/5000/1_original_photo.jxl";

const fixturePath = (name: string) =>
  fileURLToPath(new URL(`../fixtures/jxl/${name}.jxl`, import.meta.url));

let server: TestServer;
let folder: string;
let rest: typeof RestModule;
let review: typeof ReviewModule;
let scans: typeof ScansModule;
let quarantine: typeof QuarantineModule;
let stopDatabase: (() => Promise<void>) | undefined;

let isMatch = false;
const scanned: { contentType: string; bytes: Buffer }[] = [];
const quarantined: Buffer[] = [];
const objects = new Set<string>();

before(async () => {
  server = await startTestServer();
  await seed(server);
  folder = await mkdtemp(path.join(tmpdir(), "mz-jxl-integration-"));

  Object.assign(process.env, server.env, {
    CDN_URL,
    QUARANTINE_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  const database = await import("../../src/database/index.ts");
  await database.startDatabase();
  stopDatabase = database.closeDatabase;
  rest = await import("../../src/rest/Server.ts");
  review = await import("../../src/util/nsfwScan/review.ts");
  scans = await import("../../src/util/nsfwScan/scans.ts");
  quarantine = await import("../../src/util/quarantineCrypto.ts");
  const storage = await import("../../src/util/S3.ts");

  mock.method(
    storage.quarantineClient,
    "send",
    async ({ input }: { input: { Body: Buffer } }) => {
      quarantined.push(quarantine.decryptFromQuarantine(input.Body));
    },
  );
  mock.method(
    storage.s3Client,
    "send",
    async ({
      input,
    }: {
      input: { Key: string; CopySource?: string; Bucket: string };
    }) => {
      if (!input.CopySource) return void objects.delete(input.Key);
      const source = input.CopySource.slice(input.Bucket.length + 1);
      if (!objects.has(source))
        throw Object.assign(new Error(`missing ${source}`), {
          name: "NoSuchKey",
        });
      objects.add(input.Key);
    },
  );

  const realFetch = globalThis.fetch;
  mock.method(
    globalThis,
    "fetch",
    async (...[url, options]: Parameters<typeof fetch>) => {
      if (!String(url).includes("projectarachnid"))
        return realFetch(url, options);
      scanned.push({
        contentType: new Headers(options?.headers).get("content-type") ?? "",
        bytes: Buffer.from(
          await new globalThis.Response(options?.body).arrayBuffer(),
        ),
      });
      return scanResult(isMatch ? "csam" : "no-known-match");
    },
  );
});

const scanResult = (classification: string) =>
  globalThis.Response.json({ classification });

after(async () => {
  mock.restoreAll();
  await rm(folder, { recursive: true, force: true });
  await stopDatabase?.();
  await server?.stop();
});

const scan = async (name: string, onDisk: boolean) => {
  scanned.length = 0;
  const source = await readFile(fixturePath(name));
  const filePath = path.join(folder, name);
  if (onDisk) await copyFile(fixturePath(name), filePath);
  const file = {
    fieldname: "attachments",
    originalname: `${name}.jxl`,
    mimetype: "image/jxl",
    size: source.length,
    ...(onDisk ? { path: filePath } : { buffer: source }),
  } as Express.Multer.File;

  const request = {
    files: [file],
    headers: {},
    params: { channelId: OPEN_CHANNEL_ID },
    originalUrl: `/channels/${OPEN_CHANNEL_ID}/messages`,
    ip: "203.0.113.9",
    socket: {},
    app: { get: () => undefined },
    user: {
      id: USER_IDS.member,
      username: "member",
      email: "member@example.com",
      flags: "0",
    },
  } as unknown as Request;
  const response = { once: () => undefined } as unknown as Response;

  let failure: unknown;
  await rest.scanUploads(request, response, ((error?: unknown) => {
    failure = error;
  }) as NextFunction);
  return { file, source, failure: failure as Error | undefined };
};

describe("scanning JXL uploads", () => {
  test("the child-safety scan gets the decoded picture", async () => {
    const attachment = await scan("alpha", true);
    assert.equal(attachment.failure, undefined);
    assert.deepEqual(
      scanned.map(({ contentType }) => contentType),
      ["image/webp"],
    );
    assert.deepEqual(scanned[0].bytes, attachment.file.buffer);

    const avatar = await scan("animated", false);
    assert.equal(avatar.failure, undefined);
    assert.equal(scanned[0].contentType, "image/gif");
    assert.deepEqual(scanned[0].bytes, avatar.file.buffer);
  });

  test("unreadable and oversized files never get through", async () => {
    const { failure } = await scan("oversized", true);
    assert.match(failure?.message ?? "", /megapixels/);
    assert.equal(scanned.length, 0);
  });
});

describe("staff review of a JXL attachment", () => {
  const attachment: APIAttachment = {
    id: "1",
    filename: "photo.webp",
    size: 10,
    contentType: "image/webp",
    url: `${CDN_URL}/${DISPLAY_KEY}`,
    animated: true,
    original: {
      filename: "photo.jxl",
      size: 20,
      contentType: "image/jxl",
      url: `${CDN_URL}/${ORIGINAL_KEY}`,
    },
  };

  const storedMessage = async () => {
    const { rows } = await server.pool.query(
      `select attachments, embeds from messages where id = 5000`,
    );
    return rows[0] as {
      attachments: APIAttachment[];
      embeds: APIMessageEmbed[];
    };
  };

  before(async () => {
    objects.add(DISPLAY_KEY).add(ORIGINAL_KEY);
    await server.pool.query(
      `insert into messages (id, "authorId", "channelId", "spaceId", attachments)
       values (5000, $1, $2, $3, $4::jsonb)`,
      [
        USER_IDS.member,
        OPEN_CHANNEL_ID,
        SPACE_ID,
        JSON.stringify([{ ...attachment, nsfwStatus: "pending" }]),
      ],
    );
    await scans.queueAttachmentScans({
      targetType: "message_attachment",
      targetId: "5000",
      channelId: OPEN_CHANNEL_ID,
      spaceId: SPACE_ID,
      uploaderId: USER_IDS.member,
      attachments: [{ ...attachment, nsfwStatus: "pending" }],
    });
    await server.pool.query(`update nsfw_scans set status = 'review'`);
  });

  const currentScan = async () => {
    const { rows } = await server.pool.query(`select id from nsfw_scans`);
    return review.loadScan(rows[0].id);
  };

  test("removing it takes the original out of public reach", async () => {
    await review.confirmScan(await currentScan(), USER_IDS.admin);
    const { attachments } = await storedMessage();
    assert.equal(attachments[0].nsfwStatus, "removed");
    assert.equal(attachments[0].original, undefined);
    assert.equal(objects.size, 2);
    for (const key of objects) assert.ok(key.startsWith("nsfw-removed/"), key);
  });

  test("clearing it brings both files back as a GIF embed", async () => {
    await review.clearScan(await currentScan(), USER_IDS.admin);
    assert.deepEqual([...objects].sort(), [ORIGINAL_KEY, DISPLAY_KEY].sort());
    const { attachments, embeds } = await storedMessage();
    assert.deepEqual(attachments, []);
    assert.equal(embeds[0].type, "gifv");
    assert.deepEqual({ ...embeds[0].original }, attachment.original);
  });

  test("the retention purge deletes both files", async () => {
    await server.pool.query(
      `update messages set attachments = $1::jsonb, embeds = '[]'::jsonb where id = 5000`,
      [JSON.stringify([attachment])],
    );
    await server.pool.query(
      `update nsfw_scans set status = 'review', "reviewedAt" = null`,
    );
    await review.confirmScan(await currentScan(), USER_IDS.admin);
    await server.pool.query(
      `update nsfw_scans set "reviewedAt" = now() - interval '100 days'`,
    );
    assert.equal(objects.size, 2);
    assert.equal(await review.purgeExpiredSafetyFiles(), 1);
    assert.deepEqual([...objects], []);
  });
});

describe("a child-safety match", () => {
  test("quarantines the original file, not the converted one", async () => {
    isMatch = true;
    const { failure, source } = await scan("rotated", true);
    assert.equal(failure?.message, "Upload rejected by content policy");
    assert.equal(quarantined.length, 1);
    assert.deepEqual(quarantined[0], source);

    const { rows } = await server.pool.query(
      `select filename, "mimeType" from child_safety_incidents`,
    );
    assert.deepEqual(rows, [
      { filename: "rotated.jxl", mimeType: "image/jxl" },
    ]);
  });
});
