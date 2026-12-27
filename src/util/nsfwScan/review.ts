import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import {
  db,
  messagesTable,
  nsfwScansTable,
  postsTable,
  staffActionsTable,
} from "@mutualzz/database";
import type { APIAttachment, StaffActionType } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { and, eq, inArray, isNull, isNotNull, lt, or, sql } from "drizzle-orm";
import { bucketName, s3Client } from "../S3.ts";
import { Snowflake } from "../Snowflake.ts";
import { notifyUploader } from "./notices.ts";
import {
  applyVerdict,
  gifEmbedFromAttachment,
  IS_TEST_ENVIRONMENT,
  isGifLike,
  moveObject,
  type NsfwScanRow,
  originalFileKeys,
  publishMessageUpdate,
  publishPostUpdate,
  REVIEW_PREFIX,
  withGifEmbed,
} from "./scans.ts";

export const SAFETY_FILE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const SAFETY_PURGE_SWEEP_EVERY_MS = 60 * 60 * 1000;
const PURGE_BATCH_SIZE = 50;

const CLEARABLE = new Set(["review", "removed", "failed", "confirmed"]);
const CONFIRMABLE = new Set(["review", "removed", "failed"]);

const isSingleUpload = (scan: NsfwScanRow) => scan.itemId === "";

export const storedFileKey = (scan: NsfwScanRow) => {
  if (scan.filePurgedAt) return null;
  if (scan.removedKey) return scan.removedKey;
  if (isSingleUpload(scan)) return scan.objectKey || null;
  return scan.action === "removed" ? null : scan.objectKey;
};

const deleteObject = (key: string) =>
  s3Client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));

const restoreRemovedFile = async (scan: NsfwScanRow) => {
  if (!scan.removedKey || scan.filePurgedAt) return false;
  await moveObject(scan.removedKey, scan.objectKey);
  const originalKeys = originalFileKeys(scan.id, scan.originalItem);
  if (originalKeys)
    await moveObject(originalKeys.removedKey, originalKeys.objectKey);
  return true;
};

const restoredMedia = (
  attachments: APIAttachment[],
  original: APIAttachment,
) => {
  const remaining = attachments.filter(
    (attachment) => attachment.id !== original.id,
  );
  if (isGifLike(original))
    return {
      attachments: remaining,
      gifEmbed: gifEmbedFromAttachment(original),
    };
  return {
    attachments: attachments.map((attachment) =>
      attachment.id === original.id ? original : attachment,
    ),
    gifEmbed: undefined,
  };
};

const restoreMessageAttachment = async (
  scan: NsfwScanRow,
  original: APIAttachment,
) => {
  const message = await db.query.messagesTable.findFirst({
    where: eq(messagesTable.id, scan.targetId),
    columns: { id: true, channelId: true, attachments: true, embeds: true },
  });
  if (!message) return false;

  const restored = restoredMedia(message.attachments, original);
  await db
    .update(messagesTable)
    .set({
      attachments: restored.attachments,
      ...withGifEmbed(message.embeds, restored.gifEmbed),
    })
    .where(eq(messagesTable.id, message.id));
  await publishMessageUpdate(
    message.id,
    message.channelId.toString(),
    scan.uploaderId.toString(),
  );
  return true;
};

const restorePostAttachment = async (
  scan: NsfwScanRow,
  original: APIAttachment,
) => {
  const post = await db.query.postsTable.findFirst({
    where: eq(postsTable.id, scan.targetId),
    columns: { id: true, attachments: true, embeds: true },
  });
  if (!post) return false;

  const restored = restoredMedia(post.attachments, original);
  await db
    .update(postsTable)
    .set({
      attachments: restored.attachments,
      ...withGifEmbed(post.embeds, restored.gifEmbed),
    })
    .where(eq(postsTable.id, post.id));
  await publishPostUpdate(post.id);
  return true;
};

const unmarkPost = async (scan: NsfwScanRow) => {
  const [post] = await db
    .update(postsTable)
    .set({ nsfw: false, nsfwDetected: false })
    .where(eq(postsTable.id, scan.targetId))
    .returning({ id: postsTable.id });
  if (post) await publishPostUpdate(post.id);
};

const clearAttachment = async (scan: NsfwScanRow) => {
  if (scan.action === "marked_post_nsfw") return unmarkPost(scan);

  if (scan.status === "removed" || scan.status === "confirmed") {
    if (!scan.originalItem || !(await restoreRemovedFile(scan))) return;
    if (scan.targetType === "post_attachment")
      await restorePostAttachment(scan, scan.originalItem);
    else await restoreMessageAttachment(scan, scan.originalItem);
    return;
  }

  await applyVerdict(scan, "clean");
};

const logStaffAction = (
  actorId: string,
  scan: NsfwScanRow,
  action: StaffActionType,
  reason: string | undefined,
) =>
  db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: scan.uploaderId,
    spaceId: scan.spaceId,
    action,
    reason: `Safety review ${scan.id}${reason ? `: ${reason}` : ""}`,
  });

export const loadScan = async (scanId: string) => {
  const scan = await db.query.nsfwScansTable.findFirst({
    where: and(
      eq(nsfwScansTable.id, BigInt(scanId)),
      eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
    ),
  });
  if (!scan) throw new HttpException(HttpStatusCode.NotFound, "Scan not found");
  return scan;
};

export const clearScan = async (
  scan: NsfwScanRow,
  actorId: string,
  reason?: string,
) => {
  if (!CLEARABLE.has(scan.status))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Only flagged media can be cleared",
    );

  if (isSingleUpload(scan)) {
    const key = storedFileKey(scan);
    if (key) await deleteObject(key);
  } else {
    await clearAttachment(scan);
  }

  await db
    .update(nsfwScansTable)
    .set({
      status: "cleared",
      reviewedById: BigInt(actorId),
      reviewedAt: new Date(),
      removedKey: null,
      ...(isSingleUpload(scan) ? { filePurgedAt: new Date() } : {}),
    })
    .where(eq(nsfwScansTable.id, scan.id));

  await logStaffAction(actorId, scan, "safety_review.clear", reason);
  await notifyUploader(scan, "cleared", {
    filename: scan.originalItem?.filename,
    afterReview: true,
  });
};

export const confirmScan = async (
  scan: NsfwScanRow,
  actorId: string,
  reason?: string,
) => {
  if (!CONFIRMABLE.has(scan.status))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Only flagged media can be confirmed",
    );

  const alreadyRemoved = scan.status === "removed";
  let updates: Partial<typeof nsfwScansTable.$inferInsert> = {};

  if (!alreadyRemoved && !isSingleUpload(scan)) {
    const applied = await applyVerdict(scan, "removed");
    updates = {
      action: applied?.markedPostNsfw ? "marked_post_nsfw" : "removed",
      removedKey: applied?.removedKey ?? null,
      originalItem: applied?.originalItem ?? scan.originalItem,
    };
  }

  await db
    .update(nsfwScansTable)
    .set({
      ...updates,
      status: "confirmed",
      reviewedById: BigInt(actorId),
      reviewedAt: new Date(),
    })
    .where(eq(nsfwScansTable.id, scan.id));

  await logStaffAction(actorId, scan, "safety_review.confirm", reason);
  if (!alreadyRemoved)
    await notifyUploader(
      scan,
      updates.action === "marked_post_nsfw" ? "marked_nsfw" : "removed",
      {
        filename: updates.originalItem?.filename ?? scan.originalItem?.filename,
        afterReview: true,
      },
    );
};

export const purgeExpiredSafetyFiles = async () => {
  const cutoff = new Date(Date.now() - SAFETY_FILE_RETENTION_MS);
  const expired = await db
    .select()
    .from(nsfwScansTable)
    .where(
      and(
        eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
        inArray(nsfwScansTable.status, ["removed", "confirmed"]),
        isNull(nsfwScansTable.filePurgedAt),
        or(
          isNotNull(nsfwScansTable.removedKey),
          sql`${nsfwScansTable.objectKey} like ${`${REVIEW_PREFIX}/%`}`,
        ),
        lt(
          sql`coalesce(${nsfwScansTable.reviewedAt}, ${nsfwScansTable.createdAt})`,
          cutoff,
        ),
      ),
    )
    .limit(PURGE_BATCH_SIZE);

  for (const scan of expired) {
    const key = scan.removedKey ?? scan.objectKey;
    await deleteObject(key);
    const originalKeys = originalFileKeys(scan.id, scan.originalItem);
    if (originalKeys && scan.removedKey)
      await deleteObject(originalKeys.removedKey);
    await db
      .update(nsfwScansTable)
      .set({ removedKey: null, filePurgedAt: new Date() })
      .where(eq(nsfwScansTable.id, scan.id));
  }

  return expired.length;
};
