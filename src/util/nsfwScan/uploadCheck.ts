import { PutObjectCommand } from "@aws-sdk/client-s3";
import { db, nsfwScansTable, type NsfwScanTarget } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { bucketName, s3Client } from "../S3.ts";
import { remote } from "../Services.ts";
import { Snowflake } from "../Snowflake.ts";
import { scoreImage, type NsfwScores } from "./detector.ts";
import { imageFrames } from "./frames.ts";
import { alertScannerDown } from "./notices.ts";
import {
  IS_TEST_ENVIRONMENT,
  REMOVED_PREFIX,
  rememberedVerdict,
  REVIEW_PREFIX,
  scoreFrames,
  type Verdict,
  verdictFromScores,
} from "./scans.ts";
import { apngToWebp, isApng } from "../stickers.ts";

export type UploadVerdict = Verdict | "unavailable";

interface ImageCheckInput {
  buffer: Buffer;
  contentType: string;
  uploaderId: string;
  targetType: NsfwScanTarget;
  targetId?: string | null;
  spaceId?: string | null;
  channelId?: string | null;
}

const DETECTOR_INPUT_SIZE = 448;
const SCORE_CALL_TIMEOUT_MS = 30_000;

const scoreThumbnails = remote(
  "scanner",
  "nsfwScoreThumbnails",
  (thumbnailsBase64: string[]): Promise<NsfwScores> =>
    scoreFrames(
      thumbnailsBase64.map((thumbnail) => Buffer.from(thumbnail, "base64")),
      scoreImage,
    ),
  { timeoutMs: SCORE_CALL_TIMEOUT_MS },
);

const makeThumbnail = (buffer: Buffer) =>
  sharp(buffer, { animated: false })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize(DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE, {
      fit: "fill",
      kernel: "cubic",
    })
    .png()
    .toBuffer();

const keepForStaff = async (
  prefix: string,
  scanId: bigint,
  input: ImageCheckInput,
) => {
  const key = `${prefix}/${scanId}/upload`;
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: input.buffer,
      ContentType: input.contentType,
    }),
  );
  return key;
};

const recordFlaggedUpload = async (
  input: ImageCheckInput,
  verdict: Exclude<Verdict, "clean">,
  sha256: string,
  scores: NsfwScores | null,
) => {
  const scanId = BigInt(Snowflake.generate());
  const storedKey = await keepForStaff(
    verdict === "review" ? REVIEW_PREFIX : REMOVED_PREFIX,
    scanId,
    input,
  );

  await db.insert(nsfwScansTable).values({
    id: scanId,
    targetType: input.targetType,
    targetId: BigInt(input.targetId ?? input.uploaderId),
    itemId: "",
    channelId: input.channelId ? BigInt(input.channelId) : null,
    spaceId: input.spaceId ? BigInt(input.spaceId) : null,
    uploaderId: BigInt(input.uploaderId),
    objectKey: storedKey,
    contentType: input.contentType,
    sha256,
    status: verdict,
    highScore: scores?.high ?? null,
    nsfwScore: scores?.nsfw ?? null,
    action: verdict === "removed" ? "removed" : "sent_to_review",
    removedKey: verdict === "removed" ? storedKey : null,
    isTest: IS_TEST_ENVIRONMENT,
  });
};

interface ImageScore {
  verdict: UploadVerdict | "unreadable";
  sha256: string;
  scores: NsfwScores | null;
}

export const scoreImageBuffer = async (
  buffer: Buffer,
  source: string,
): Promise<ImageScore> => {
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const remembered = await rememberedVerdict(sha256);
  if (remembered) return { verdict: remembered, sha256, scores: null };

  let thumbnails: Buffer[];
  try {
    const frames = await imageFrames(buffer);
    thumbnails = await Promise.all(frames.map(makeThumbnail));
  } catch {
    return { verdict: "unreadable", sha256, scores: null };
  }

  try {
    const scores = await scoreThumbnails(
      thumbnails.map((thumbnail) => thumbnail.toString("base64")),
    );
    return {
      verdict: verdictFromScores(scores.high, scores.nsfw),
      sha256,
      scores,
    };
  } catch (error) {
    alertScannerDown(`${source}: ${String(error)}`);
    return { verdict: "unavailable", sha256, scores: null };
  }
};

export const checkImageBuffer = async (
  input: ImageCheckInput,
): Promise<UploadVerdict> => {
  if (!input.contentType.startsWith("image/")) return "clean";

  const { verdict, sha256, scores } = await scoreImageBuffer(
    input.buffer,
    "upload check",
  );
  if (verdict === "unreadable") {
    alertScannerDown("upload check: image could not be decoded");
    return "unavailable";
  }
  if (verdict === "unavailable") return verdict;

  if (verdict !== "clean")
    await recordFlaggedUpload(input, verdict, sha256, scores);

  return verdict;
};

const SAFETY_FILTER_REFUSALS = {
  removed: {
    status: HttpStatusCode.BadRequest,
    code: "SAFETY_BLOCKED",
    message: "This image was blocked by the safety filter",
  },
  review: {
    status: HttpStatusCode.BadRequest,
    code: "SAFETY_REVIEW",
    message:
      "This image is being reviewed by our team. You'll get a notice when it's approved",
  },
  unavailable: {
    status: HttpStatusCode.ServiceUnavailable,
    code: "SAFETY_UNAVAILABLE",
    message: "Image uploads are temporarily unavailable, try again in a moment",
  },
} as const;

const uploadedFiles = (req: Request): Express.Multer.File[] =>
  req.file
    ? [req.file]
    : Array.isArray(req.files)
      ? req.files
      : Object.values(req.files ?? {}).flat();

const snowflakeParam = (req: Request, name?: string) => {
  const value = name ? req.params[name] : undefined;
  return typeof value === "string" && /^\d+$/.test(value) ? value : null;
};

type UploadTargets = NsfwScanTarget | Partial<Record<string, NsfwScanTarget>>;

export const nsfwUploadCheck =
  (targets: UploadTargets, targetIdParam?: string) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = req.user;
      if (!user)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      for (const file of uploadedFiles(req)) {
        if (!file.mimetype.startsWith("image/")) continue;

        const targetType =
          typeof targets === "string" ? targets : targets[file.fieldname];
        if (!targetType)
          throw new HttpException(HttpStatusCode.BadRequest, "Unexpected file");

        const rawBuffer = file.buffer ?? (await readFile(file.path));
        const animatedPng = isApng(Buffer.from(rawBuffer));

        const verdict = await checkImageBuffer({
          buffer: animatedPng
            ? await apngToWebp(Buffer.from(rawBuffer))
            : rawBuffer,
          contentType: animatedPng ? "image/webp" : file.mimetype,
          uploaderId: (req.botOwner ?? user).id,
          targetType,
          targetId: snowflakeParam(req, targetIdParam) ?? user.id,
          spaceId: snowflakeParam(req, "spaceId"),
          channelId: snowflakeParam(req, "channelId"),
        });
        if (verdict === "clean") continue;

        const { status, code, message } = SAFETY_FILTER_REFUSALS[verdict];
        res.status(status).json({ message, code });
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
