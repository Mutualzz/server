import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
} from "@aws-sdk/client-s3";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  db,
  messagesTable,
  nsfwScansTable,
  postsTable,
  type NsfwScanStatus,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import type {
  APIAttachment,
  APIMessage,
  APIMessageEmbed,
  APIPost,
  SafetyReviewAction,
} from "@mutualzz/types";
import { and, asc, desc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execNormalized } from "../dbHelpers.ts";
import { getChannel, getFriendIds, publicUserColumns } from "../Helpers.ts";
import { attachHashtagsToPosts } from "../hashtags.ts";
import { canSeeNsfw } from "../nsfw.ts";
import { attachExpressionsToPosts } from "../postEngagement.ts";
import { isUnpublishedPost } from "../postVisibility.ts";
import { emitEvent } from "../RabbitMQ.ts";
import { hydrateMessagesForResponse } from "../reactions.ts";
import { bucketName, s3Client } from "../S3.ts";
import { Snowflake } from "../Snowflake.ts";
import {
  DetectorUnavailableError,
  scoreImage,
  type NsfwScores,
} from "./detector.ts";
import {
  alertScannerDown,
  alertStaffOfScan,
  notifyUploader,
} from "./notices.ts";
import {
  FrameToolMissingError,
  imageFrames,
  isVideoType,
  MAX_QUEUED_IMAGE_FRAMES,
  videoFrames,
} from "./frames.ts";

export type NsfwScanRow = typeof nsfwScansTable.$inferSelect;
export type Verdict = "clean" | "review" | "removed";

interface DownloadedObject {
  filePath: string;
  sha256: string;
}

export interface AppliedAction {
  removedKey?: string;
  originalItem?: APIAttachment;
  markedPostNsfw?: boolean;
}

const logger = new Logger({ tag: "NsfwScans" });

export const NSFW_SCAN_SWEEP_EVERY_MS = 1_000;
const SURE_THRESHOLD = 0.7;
const REVIEW_THRESHOLD = 0.8;
const CLAIM_BATCH_SIZE = 4;
const CLAIM_LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 6;
const RETRY_BASE_MS = 60_000;
const UNAVAILABLE_RETRY_MS = 60_000;
export const REMOVED_PREFIX = "nsfw-removed";
export const REVIEW_PREFIX = "nsfw-review";
export const IS_TEST_ENVIRONMENT = process.env.NODE_ENV !== "production";

export const GIF_TYPE = "image/gif";

const isScannableType = (contentType: string) =>
  contentType.startsWith("image/") || isVideoType(contentType);

export const isGifLike = (attachment: APIAttachment) =>
  attachment.contentType === GIF_TYPE || attachment.animated === true;

export const gifEmbedFromAttachment = (
  gif: APIAttachment,
): APIMessageEmbed => ({
  type: "gifv",
  url: gif.url,
  media: gif.url,
  image: gif.url,
  title: gif.filename,
  spoiler: gif.spoiler,
  ...(gif.nsfw ? { nsfw: true } : {}),
  ...(gif.original ? { original: gif.original } : {}),
});

export const prepareUploadedMedia = (
  uploaded: APIAttachment[],
  holdForScan: boolean,
) => {
  if (holdForScan) {
    const attachments = holdScannableAttachments(uploaded);
    return {
      attachments: attachments.filter(
        (attachment) => !isGifLike(attachment) || attachment.nsfwStatus,
      ),
      gifEmbeds: attachments
        .filter((attachment) => isGifLike(attachment) && !attachment.nsfwStatus)
        .map(gifEmbedFromAttachment),
    };
  }

  return {
    attachments: uploaded.filter((attachment) => !isGifLike(attachment)),
    gifEmbeds: uploaded.filter(isGifLike).map(gifEmbedFromAttachment),
  };
};

export const attachmentObjectKey = (url: string) => {
  const prefix = `${process.env.CDN_URL ?? ""}/attachments/`;
  if (!url.startsWith(prefix)) return null;
  return `attachments/${url.slice(prefix.length)}`;
};

const canHold = (attachment: APIAttachment) =>
  !attachment.nsfw &&
  !attachment.nsfwStatus &&
  isScannableType(attachment.contentType) &&
  attachmentObjectKey(attachment.url) !== null;

export const holdScannableAttachments = (attachments: APIAttachment[]) =>
  attachments.map(
    (attachment): APIAttachment =>
      canHold(attachment)
        ? { ...attachment, nsfwStatus: "pending" }
        : attachment,
  );

export const queueAttachmentScans = async ({
  targetType,
  targetId,
  channelId,
  spaceId,
  uploaderId,
  attachments,
}: {
  targetType: "message_attachment" | "post_attachment";
  targetId: string;
  channelId?: string | null;
  spaceId?: string | null;
  uploaderId: string;
  attachments: APIAttachment[];
}) => {
  const rows = attachments.flatMap((attachment) => {
    if (attachment.nsfwStatus !== "pending") return [];
    const objectKey = attachmentObjectKey(attachment.url);
    if (!objectKey) return [];
    return [
      {
        id: BigInt(Snowflake.generate()),
        targetType,
        targetId: BigInt(targetId),
        itemId: attachment.id,
        channelId: channelId ? BigInt(channelId) : null,
        spaceId: spaceId ? BigInt(spaceId) : null,
        uploaderId: BigInt(uploaderId),
        objectKey,
        contentType: attachment.contentType,
        isTest: IS_TEST_ENVIRONMENT,
      },
    ];
  });

  if (rows.length === 0) return;
  await db.insert(nsfwScansTable).values(rows);
};

const downloadObject = async (
  key: string,
  directory: string,
): Promise<DownloadedObject | null> => {
  let body: Readable;
  try {
    const object = await s3Client.send(
      new GetObjectCommand({ Bucket: bucketName, Key: key }),
    );
    if (!object.Body) return null;
    body = object.Body as Readable;
  } catch (error) {
    if (error instanceof NoSuchKey) return null;
    throw error;
  }

  const filePath = path.join(directory, "file");
  const hash = createHash("sha256");
  await pipeline(
    body,
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(filePath),
  );

  return { filePath, sha256: hash.digest("hex") };
};

export const scoreFrames = async (
  frames: Iterable<Buffer> | AsyncIterable<Buffer>,
  score: (frame: Buffer) => Promise<NsfwScores>,
): Promise<NsfwScores> => {
  const worst: NsfwScores = { high: 0, nsfw: 0 };
  for await (const frame of frames) {
    const scores = await score(frame);
    worst.high = Math.max(worst.high, scores.high);
    worst.nsfw = Math.max(worst.nsfw, scores.nsfw);
    if (verdictFromScores(worst.high, worst.nsfw) === "removed") break;
  }
  return worst;
};

const scoreFile = async (filePath: string, contentType: string) => {
  if (isVideoType(contentType))
    return scoreFrames(videoFrames(filePath), scoreImage);
  return scoreFrames(
    await imageFrames(await readFile(filePath), MAX_QUEUED_IMAGE_FRAMES),
    scoreImage,
  );
};

export const moveObject = async (fromKey: string, toKey: string) => {
  await s3Client.send(
    new CopyObjectCommand({
      Bucket: bucketName,
      CopySource: `${bucketName}/${fromKey}`,
      Key: toKey,
    }),
  );
  await s3Client.send(
    new DeleteObjectCommand({ Bucket: bucketName, Key: fromKey }),
  );
};

export const originalFileKeys = (
  scanId: bigint,
  attachment: APIAttachment | null,
) => {
  const objectKey = attachment?.original
    ? attachmentObjectKey(attachment.original.url)
    : null;
  if (!objectKey) return null;
  return {
    objectKey,
    removedKey: `${REMOVED_PREFIX}/${scanId}/original/${objectKey.split("/").pop()}`,
  };
};

const moveOriginalToRemoved = async (
  scan: NsfwScanRow,
  attachment: APIAttachment,
) => {
  const keys = originalFileKeys(scan.id, attachment);
  if (!keys) return;
  try {
    await moveObject(keys.objectKey, keys.removedKey);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "NoSuchKey") throw error;
  }
};

const moveToRemoved = async (scan: NsfwScanRow, attachment: APIAttachment) => {
  await moveOriginalToRemoved(scan, attachment);

  const fileName = scan.objectKey.split("/").pop() ?? "file";
  const removedKey = `${REMOVED_PREFIX}/${scan.id}/${fileName}`;

  await moveObject(scan.objectKey, removedKey);
  return removedKey;
};

export const publishMessageUpdate = async (
  messageId: bigint,
  channelId: string,
  viewerId: string,
) => {
  const channel = await getChannel(channelId);
  const updated = await execNormalized<APIMessage>(
    db.query.messagesTable.findFirst({
      where: eq(messagesTable.id, messageId),
      with: { author: { columns: publicUserColumns } },
    }),
  );
  if (!updated || !channel) return;

  const [hydrated] = await hydrateMessagesForResponse(
    [{ ...updated, channel }],
    viewerId,
  );

  await Promise.all([
    emitEvent({
      event: "MessageUpdate",
      channel_id: channelId,
      data: hydrated,
    }),
    setCache("message", hydrated.id, hydrated),
    invalidateCache("messages", channelId),
  ]);
};

const changeAttachment = async (
  scan: NsfwScanRow,
  verdict: Verdict,
  attachments: APIAttachment[],
) => {
  const index = attachments.findIndex(
    (attachment) => attachment.id === scan.itemId,
  );
  if (index < 0) return null;

  const { nsfwStatus, ...original } = attachments[index];
  if (
    verdict === "clean" &&
    nsfwStatus !== "pending" &&
    nsfwStatus !== "review"
  )
    return { original, changed: null, removedKey: undefined };

  if (verdict === "clean" && isGifLike(original))
    return {
      original,
      removedKey: undefined,
      changed: attachments.filter(
        (_attachment, attachmentIndex) => attachmentIndex !== index,
      ),
      gifEmbed: gifEmbedFromAttachment(original),
    };

  let removedKey: string | undefined;
  let replacement: APIAttachment;

  if (verdict === "clean") {
    replacement = original;
  } else if (verdict === "review") {
    replacement = { ...original, nsfwStatus: "review" };
  } else {
    removedKey = await moveToRemoved(scan, original);
    replacement = {
      id: original.id,
      filename: original.filename,
      size: original.size,
      contentType: original.contentType,
      url: "",
      spoiler: original.spoiler,
      nsfwStatus: "removed",
    };
  }

  return {
    original,
    removedKey,
    gifEmbed: undefined,
    changed: attachments.map((attachment, attachmentIndex) =>
      attachmentIndex === index ? replacement : attachment,
    ),
  };
};

export const withGifEmbed = (
  embeds: APIMessageEmbed[] | null,
  gifEmbed: APIMessageEmbed | undefined,
) => (gifEmbed ? { embeds: [...(embeds ?? []), gifEmbed] } : {});

const applyToMessageAttachment = async (
  scan: NsfwScanRow,
  verdict: Verdict,
): Promise<AppliedAction | null> => {
  const message = await db.query.messagesTable.findFirst({
    where: eq(messagesTable.id, scan.targetId),
    columns: { id: true, channelId: true, attachments: true, embeds: true },
  });
  if (!message) return null;

  const change = await changeAttachment(scan, verdict, message.attachments);
  if (!change) return null;
  if (!change.changed) return {};

  await db
    .update(messagesTable)
    .set({
      attachments: change.changed,
      ...withGifEmbed(message.embeds, change.gifEmbed),
    })
    .where(eq(messagesTable.id, message.id));

  await publishMessageUpdate(
    message.id,
    message.channelId.toString(),
    scan.uploaderId.toString(),
  );

  return { removedKey: change.removedKey, originalItem: change.original };
};

export const publishPostUpdate = async (postId: bigint) => {
  const post = await execNormalized<APIPost>(
    db.query.postsTable.findFirst({
      where: eq(postsTable.id, postId),
      with: { author: { columns: publicUserColumns } },
    }),
  );
  if (!post) return;

  await Promise.all([
    deleteCache("post", post.id),
    invalidateCache("posts", post.authorId),
  ]);
  if (isUnpublishedPost(post)) return;

  const [withHashtags] = await attachHashtagsToPosts([post]);
  const [hydrated] = await attachExpressionsToPosts([withHashtags]);
  const recipientIds = [post.authorId, ...(await getFriendIds(post.authorId))];

  await Promise.all(
    recipientIds.map((recipientId) =>
      emitEvent({ event: "PostUpdate", user_id: recipientId, data: hydrated }),
    ),
  );
};

const applyToPostAttachment = async (
  scan: NsfwScanRow,
  verdict: Verdict,
  { canMarkPost = true }: { canMarkPost?: boolean } = {},
): Promise<AppliedAction | null> => {
  const post = await db.query.postsTable.findFirst({
    where: eq(postsTable.id, scan.targetId),
    columns: { id: true, authorId: true, attachments: true, embeds: true },
  });
  if (!post) return null;

  const marksPostNsfw =
    canMarkPost &&
    verdict === "removed" &&
    (await canSeeNsfw(post.authorId.toString()));
  const change = await changeAttachment(
    scan,
    marksPostNsfw ? "clean" : verdict,
    post.attachments,
  );
  if (!change) return null;
  if (!change.changed && !marksPostNsfw) return {};

  await db
    .update(postsTable)
    .set({
      ...(change.changed ? { attachments: change.changed } : {}),
      ...withGifEmbed(post.embeds, change.gifEmbed),
      ...(marksPostNsfw ? { nsfw: true, nsfwDetected: true } : {}),
    })
    .where(eq(postsTable.id, post.id));

  await publishPostUpdate(post.id);

  return {
    removedKey: change.removedKey,
    originalItem: change.original,
    markedPostNsfw: marksPostNsfw,
  };
};

export const removeAttachmentForStaff = (scan: NsfwScanRow) =>
  scan.targetType === "post_attachment"
    ? applyToPostAttachment(scan, "removed", { canMarkPost: false })
    : applyToMessageAttachment(scan, "removed");

export const applyVerdict = (scan: NsfwScanRow, verdict: Verdict) =>
  scan.targetType === "post_attachment"
    ? applyToPostAttachment(scan, verdict)
    : applyToMessageAttachment(scan, verdict);

export const rememberedVerdict = async (
  sha256: string,
  excludeScanId?: bigint,
): Promise<Verdict | null> => {
  const [previous] = await db
    .select({ status: nsfwScansTable.status })
    .from(nsfwScansTable)
    .where(
      and(
        eq(nsfwScansTable.sha256, sha256),
        eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
        inArray(nsfwScansTable.status, ["cleared", "confirmed", "removed"]),
        excludeScanId ? ne(nsfwScansTable.id, excludeScanId) : undefined,
      ),
    )
    .orderBy(
      desc(
        sql`coalesce(${nsfwScansTable.reviewedAt}, ${nsfwScansTable.createdAt})`,
      ),
    )
    .limit(1);

  if (!previous) return null;
  return previous.status === "cleared" ? "clean" : "removed";
};

export const verdictFromScores = (high: number, nsfw: number): Verdict => {
  if (high >= SURE_THRESHOLD) return "removed";
  if (nsfw >= REVIEW_THRESHOLD) return "review";
  return "clean";
};

const finishScan = (
  scan: NsfwScanRow,
  values: Partial<typeof nsfwScansTable.$inferInsert> & {
    status: NsfwScanStatus;
  },
) =>
  db
    .update(nsfwScansTable)
    .set({ ...values, lastError: null })
    .where(eq(nsfwScansTable.id, scan.id));

const scanFile = async (scan: NsfwScanRow) => {
  const directory = await mkdtemp(path.join(tmpdir(), "mz-nsfw-scan-"));
  try {
    const downloaded = await downloadObject(scan.objectKey, directory);
    if (!downloaded) return null;

    const remembered = await rememberedVerdict(downloaded.sha256, scan.id);
    const scores = remembered
      ? null
      : await scoreFile(downloaded.filePath, scan.contentType);
    return { sha256: downloaded.sha256, remembered, scores };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const processScan = async (scan: NsfwScanRow) => {
  const scanned = await scanFile(scan);
  if (!scanned) return finishScan(scan, { status: "gone" });

  const { sha256, remembered, scores } = scanned;
  const verdict =
    remembered ?? verdictFromScores(scores?.high ?? 0, scores?.nsfw ?? 0);

  const applied = await applyVerdict(scan, verdict);
  if (!applied) return finishScan(scan, { status: "gone", sha256 });

  const action = actionFor(verdict, applied);
  await finishScan(scan, {
    status: verdict,
    sha256,
    highScore: scores?.high ?? null,
    nsfwScore: scores?.nsfw ?? null,
    action,
    removedKey: applied.removedKey ?? null,
    originalItem: verdict === "clean" ? null : (applied.originalItem ?? null),
  });

  if (!action || !applied.originalItem) return;
  const filename = applied.originalItem.filename;
  if (action === "sent_to_review")
    return notifyUploader(scan, "review", { filename });

  await notifyUploader(
    scan,
    action === "marked_post_nsfw" ? "marked_nsfw" : "removed",
    {
      filename,
    },
  );
  await alertStaffOfScan("removed", scan);
};

const actionFor = (
  verdict: Verdict,
  applied: AppliedAction,
): SafetyReviewAction | null => {
  if (verdict === "review") return "sent_to_review";
  if (verdict !== "removed") return null;
  return applied.markedPostNsfw ? "marked_post_nsfw" : "removed";
};

const recordFailure = async (scan: NsfwScanRow, error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const givesUp = scan.attempts >= MAX_ATTEMPTS;

  await db
    .update(nsfwScansTable)
    .set({
      status: givesUp ? "failed" : "queued",
      ...(givesUp ? { action: "held" as const } : {}),
      lastError: message.slice(0, 1000),
      nextAttemptAt: new Date(
        Date.now() + RETRY_BASE_MS * 2 ** Math.max(scan.attempts - 1, 0),
      ),
    })
    .where(eq(nsfwScansTable.id, scan.id));

  logger.warn(
    `Scan ${scan.id} failed (attempt ${scan.attempts}${givesUp ? ", giving up" : ""}): ${message}`,
  );
  if (givesUp) await alertStaffOfScan("failed", scan);
};

const releaseClaims = async (scans: NsfwScanRow[], reason: string) => {
  await db
    .update(nsfwScansTable)
    .set({
      attempts: sql`greatest(${nsfwScansTable.attempts} - 1, 0)`,
      nextAttemptAt: new Date(Date.now() + UNAVAILABLE_RETRY_MS),
      lastError: reason.slice(0, 1000),
    })
    .where(
      inArray(
        nsfwScansTable.id,
        scans.map((scan) => scan.id),
      ),
    );

  alertScannerDown(`holding ${scans.length} scans: ${reason}`);
};

export const processNsfwScans = async () => {
  const now = new Date();
  const due = db
    .select({ id: nsfwScansTable.id })
    .from(nsfwScansTable)
    .where(
      and(
        eq(nsfwScansTable.status, "queued"),
        eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
        lte(nsfwScansTable.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(nsfwScansTable.nextAttemptAt))
    .limit(CLAIM_BATCH_SIZE)
    .for("update", { skipLocked: true });

  const claimed = await db
    .update(nsfwScansTable)
    .set({
      nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
      attempts: sql`${nsfwScansTable.attempts} + 1`,
    })
    .where(inArray(nsfwScansTable.id, due))
    .returning();

  for (const [position, scan] of claimed.entries()) {
    try {
      await processScan(scan);
    } catch (error) {
      if (
        error instanceof DetectorUnavailableError ||
        error instanceof FrameToolMissingError
      ) {
        await releaseClaims(claimed.slice(position), error.message);
        return position;
      }
      await recordFailure(scan, error);
    }
  }

  return claimed.length;
};
