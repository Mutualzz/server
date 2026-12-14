import { userFlags } from "@mutualzz/bitfield";
import { db, usersTable, type nsfwScansTable } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { sql } from "drizzle-orm";
import { createNotification } from "../notifications.ts";
import { redis } from "../Redis.ts";

type NsfwScanRow = typeof nsfwScansTable.$inferSelect;

export type UploaderNotice = "removed" | "review" | "cleared" | "marked_nsfw";
export type SafetyStaffAlertKind = "removed" | "failed" | "scanner_down";

const logger = new Logger({ tag: "NsfwNotices" });

const SCANNER_ALERT_KEY = "nsfw-scan:scanner-alert";
const SCANNER_ALERT_COOLDOWN_SECONDS = 15 * 60;

const UPLOADER_NOTICE_TYPES = {
  removed: "safety_media_removed",
  review: "safety_media_review",
  cleared: "safety_media_cleared",
  marked_nsfw: "safety_post_marked_nsfw",
} as const;

const scanDetails = (scan: NsfwScanRow, filename?: string | null) => ({
  scanId: String(scan.id),
  targetType: scan.targetType,
  ...(filename ? { filename } : {}),
  ...(scan.targetType === "post_attachment"
    ? { postId: String(scan.targetId) }
    : {}),
  ...(scan.spaceId ? { spaceId: String(scan.spaceId) } : {}),
});

export const notifyUploader = async (
  scan: NsfwScanRow,
  notice: UploaderNotice,
  extra: { filename?: string | null; afterReview?: boolean } = {},
) => {
  const isMessage = scan.targetType === "message_attachment";
  try {
    await createNotification({
      userId: String(scan.uploaderId),
      type: UPLOADER_NOTICE_TYPES[notice],
      channelId: isMessage && scan.channelId ? String(scan.channelId) : null,
      messageId: isMessage ? String(scan.targetId) : null,
      data: {
        ...scanDetails(scan, extra.filename),
        ...(extra.afterReview ? { afterReview: "true" } : {}),
      },
    });
  } catch (error) {
    logger.error(`Uploader notice for scan ${scan.id} failed`, error);
  }
};

const notifyStaff = async (
  kind: SafetyStaffAlertKind,
  details: Record<string, string> = {},
) => {
  try {
    const staffUsers = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(sql`(${usersTable.flags} & ${userFlags.Staff}) <> 0`);

    await Promise.all(
      staffUsers.map((staffUser) =>
        createNotification({
          userId: String(staffUser.id),
          type: "safety_staff_alert",
          data: { kind, ...details },
        }).catch((error) =>
          logger.error(`Staff alert to ${staffUser.id} failed`, error),
        ),
      ),
    );
  } catch (error) {
    logger.error("Sending staff alerts failed", error);
  }
};

export const alertStaffOfScan = (
  kind: Exclude<SafetyStaffAlertKind, "scanner_down">,
  scan: NsfwScanRow,
) => notifyStaff(kind, scanDetails(scan));

export const alertScannerDown = (reason: string) => {
  logger.error(`NSFW scanner unavailable: ${reason}`);
  void redis
    .set(SCANNER_ALERT_KEY, "1", "EX", SCANNER_ALERT_COOLDOWN_SECONDS, "NX")
    .then((claimed) => {
      if (claimed === "OK") return notifyStaff("scanner_down");
    })
    .catch((error) => logger.error("Scanner alert throttle failed", error));
};
