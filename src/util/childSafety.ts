import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  childSafetyIncidentsTable,
  db,
  staffActionsTable,
  usersTable,
} from "@mutualzz/database";
import type { ChildSafetyDetector } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import type { StaffActionType } from "@mutualzz/types";
import { userFlags } from "@mutualzz/bitfield";
import { and, eq, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { setUserDisabled } from "./accountDisable";
import {
  checkArachnid,
  hasNcmecCredentials,
  reportToNCMEC,
} from "./contentSafety";
import { getChannel } from "./Helpers";
import { createNotification } from "./notifications";
import {
  decryptFromQuarantine,
  encryptForQuarantine,
} from "./quarantineCrypto";
import { quarantineBucketName, quarantineClient } from "./S3";
import { Snowflake } from "./Snowflake";
import { applySpaceLockdown } from "./spaceLockdown";
import { redis } from "./Redis";

const MAX_NCMEC_ATTEMPTS = 8;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const SYSTEM_ACTOR_ID = "1";
const SCANNER_ALERT_COOLDOWN_SECONDS = 15 * 60;
export const IS_TEST_ENVIRONMENT = process.env.NODE_ENV !== "production";

const logger = new Logger({ tag: "ChildSafety" });

type ChildSafetyIncident = typeof childSafetyIncidentsTable.$inferSelect;

export class ContentPolicyRejection extends Error {}

export type ChildSafetyAlertKind =
  | "match"
  | "record_failed"
  | "ncmec_failed"
  | "scanner_down"
  | "report"
  | "link_signal";

const notifyStaff = async (
  kind: ChildSafetyAlertKind,
  details: Record<string, string> = {},
) => {
  logger.error(`[ChildSafety] ${kind} ${JSON.stringify(details)}`);

  try {
    const staffUsers = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(sql`(${usersTable.flags} & ${userFlags.Staff}) <> 0`);

    await Promise.all(
      staffUsers.map((staffUser) =>
        createNotification({
          userId: String(staffUser.id),
          type: "child_safety_alert",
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

export const alertChildSafetyReport = (
  reportId: bigint,
  targetType: string,
  targetId: string,
) =>
  void notifyStaff("report", {
    reportId: String(reportId),
    targetType,
    targetId,
  });

export const alertLinkSignal = (
  subjectType: "space" | "user",
  subjectId: string,
) =>
  notifyStaff(
    "link_signal",
    subjectType === "space" ? { spaceId: subjectId } : { userId: subjectId },
  );

export const alertScannerFailure = (error: unknown) => {
  logger.error("[ChildSafety] Scanner failed", error);
  void redis
    .set(
      "child-safety:scanner-alert",
      "1",
      "EX",
      SCANNER_ALERT_COOLDOWN_SECONDS,
      "NX",
    )
    .then((claimed) => {
      if (claimed === "OK") return notifyStaff("scanner_down");
    })
    .catch((redisError) =>
      logger.error("Scanner alert throttle failed", redisError),
    );
};

export const hasChildSafetyIncident = async (userId: string) => {
  const incident = await db.query.childSafetyIncidentsTable.findFirst({
    columns: { id: true },
    where: eq(childSafetyIncidentsTable.userId, BigInt(userId)),
  });
  return Boolean(incident);
};

export const buildNcmecAdditionalInfo = (incident: {
  spaceId: bigint | null;
  channelId: bigint | null;
  postId: bigint | null;
}) => {
  const contextParts = [
    incident.spaceId ? `space ${incident.spaceId}` : null,
    incident.channelId ? `channel ${incident.channelId}` : null,
    incident.postId ? `post ${incident.postId}` : null,
  ].filter((part) => part !== null);

  return contextParts.length > 0
    ? `Uploaded in Mutualzz ${contextParts.join(", ")}.`
    : undefined;
};

interface ChildSafetyIncidentInput {
  userId: string;
  ipAddress: string;
  uploadedAt: Date;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  route: string;
  detector: ChildSafetyDetector;
  spaceId?: string | null;
  channelId?: string | null;
  postId?: string | null;
}

export const createChildSafetyIncident = async (
  input: ChildSafetyIncidentInput,
) => {
  const incidentId = BigInt(Snowflake.generate());
  const quarantineKey = `incidents/${incidentId}`;
  const sha256 = createHash("sha256").update(input.buffer).digest("hex");

  let storedKey: string | null = null;
  let storageError: string | null = null;
  try {
    await quarantineClient.send(
      new PutObjectCommand({
        Bucket: quarantineBucketName,
        Key: quarantineKey,
        Body: encryptForQuarantine(input.buffer),
        ContentType: "application/octet-stream",
      }),
    );
    storedKey = quarantineKey;
  } catch (error) {
    storageError = `Quarantine upload failed: ${String(error)}`;
  }

  await db.insert(childSafetyIncidentsTable).values({
    id: incidentId,
    userId: BigInt(input.userId),
    ipAddress: input.ipAddress,
    uploadedAt: input.uploadedAt,
    filename: input.filename,
    mimeType: input.mimeType,
    sha256,
    route: input.route,
    spaceId: input.spaceId ? BigInt(input.spaceId) : null,
    channelId: input.channelId ? BigInt(input.channelId) : null,
    postId: input.postId ? BigInt(input.postId) : null,
    detector: input.detector,
    isTest: IS_TEST_ENVIRONMENT,
    quarantineKey: storedKey,
    ncmecStatus: storedKey ? "pending" : "failed",
    lastError: storageError,
  });

  return { incidentId, storageError };
};

export const markIncidentSubmitted = (incidentId: bigint, reportId: string) =>
  db
    .update(childSafetyIncidentsTable)
    .set({
      ncmecStatus: "submitted",
      ncmecReportId: reportId,
      ncmecSubmittedAt: new Date(),
      lastError: null,
    })
    .where(eq(childSafetyIncidentsTable.id, incidentId));

export interface ChildSafetyMatchInput {
  user: {
    id: string;
    username: string;
    email: string;
    flags: string | bigint;
  };
  ipAddress: string;
  uploadedAt: Date;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  route: string;
  detector: ChildSafetyDetector;
  spaceId?: string | null;
  channelId?: string | null;
  postId?: string | null;
}

const resolveSpaceId = async (input: ChildSafetyMatchInput) => {
  if (input.spaceId) return input.spaceId;
  if (!input.channelId) return null;

  const channel = await getChannel(input.channelId).catch(() => null);
  return channel?.spaceId ?? null;
};

export const handleChildSafetyMatch = async (input: ChildSafetyMatchInput) => {
  const spaceId = await resolveSpaceId(input);
  let incidentId: bigint | null = null;
  let needsDirectReport = false;

  try {
    const incident = await createChildSafetyIncident({
      userId: input.user.id,
      ipAddress: input.ipAddress,
      uploadedAt: input.uploadedAt,
      filename: input.filename,
      mimeType: input.mimeType,
      buffer: input.buffer,
      route: input.route,
      detector: input.detector,
      spaceId,
      channelId: input.channelId,
      postId: input.postId,
    });
    incidentId = incident.incidentId;
    if (incident.storageError) {
      needsDirectReport = true;
      void notifyStaff("record_failed", { incidentId: String(incidentId) });
    }
  } catch (error) {
    needsDirectReport = true;
    logger.error("[ChildSafety] Incident record failed", error);
    void notifyStaff("record_failed", { userId: input.user.id });
  }

  if (needsDirectReport)
    reportToNCMEC({
      userId: input.user.id,
      username: input.user.username,
      email: input.user.email,
      ipAddress: input.ipAddress,
      uploadedAt: input.uploadedAt.toISOString(),
      buffer: input.buffer,
      filename: input.filename,
      additionalInfo: buildNcmecAdditionalInfo({
        spaceId: spaceId ? BigInt(spaceId) : null,
        channelId: input.channelId ? BigInt(input.channelId) : null,
        postId: input.postId ? BigInt(input.postId) : null,
      }),
    })
      .then((reportId) =>
        incidentId ? markIncidentSubmitted(incidentId, reportId) : undefined,
      )
      .catch((error) => {
        logger.error("[NCMEC] Direct report failed", error);
        void notifyStaff(
          "ncmec_failed",
          incidentId
            ? { incidentId: String(incidentId) }
            : { userId: input.user.id },
        );
      });

  const actionReason = incidentId
    ? `Child-safety incident ${incidentId}`
    : "Child-safety incident";

  try {
    await setUserDisabled({
      target: input.user,
      actorId: SYSTEM_ACTOR_ID,
      disabled: true,
      reason: actionReason,
      notifyUser: false,
    });
  } catch (error) {
    logger.error("[ChildSafety] Disabling uploader failed", error);
  }

  if (spaceId)
    try {
      await applySpaceLockdown(spaceId, SYSTEM_ACTOR_ID, actionReason, {
        notifyOwner: false,
      });
    } catch (error) {
      logger.error("[ChildSafety] Space lockdown failed", error);
    }

  await notifyStaff("match", {
    ...(incidentId ? { incidentId: String(incidentId) } : {}),
    userId: input.user.id,
    ...(spaceId ? { spaceId } : {}),
  });

  return incidentId;
};

interface ScanBufferContext {
  userId: string;
  ipAddress: string;
  filename: string;
  route: string;
  spaceId?: string | null;
  channelId?: string | null;
}

export const scanBufferForChildSafety = async (
  buffer: Buffer,
  mimeType: string,
  context: ScanBufferContext,
) => {
  let isMatch: boolean;
  try {
    isMatch = await checkArachnid(buffer, mimeType);
  } catch (error) {
    alertScannerFailure(error);
    throw new ContentPolicyRejection(
      "Image scanning is temporarily unavailable, try again in a moment",
    );
  }

  if (!isMatch) return;

  const user = await db.query.usersTable.findFirst({
    columns: { id: true, username: true, email: true, flags: true },
    where: eq(usersTable.id, BigInt(context.userId)),
  });
  if (!user) throw new Error(`User ${context.userId} not found`);

  await handleChildSafetyMatch({
    user: { ...user, id: String(user.id) },
    ipAddress: context.ipAddress,
    uploadedAt: new Date(),
    buffer,
    filename: context.filename,
    mimeType,
    route: context.route,
    detector: "arachnid",
    spaceId: context.spaceId,
    channelId: context.channelId,
  });

  throw new ContentPolicyRejection("Rejected by content policy");
};

const readQuarantinedFile = async (quarantineKey: string) => {
  const object = await quarantineClient.send(
    new GetObjectCommand({ Bucket: quarantineBucketName, Key: quarantineKey }),
  );
  if (!object.Body)
    throw new Error(`Quarantine object ${quarantineKey} is empty`);
  return decryptFromQuarantine(await object.Body.transformToByteArray());
};

const submitIncident = async (incident: ChildSafetyIncident) => {
  try {
    if (!incident.quarantineKey)
      throw new Error("Incident has no quarantined file");

    const user = await db.query.usersTable.findFirst({
      columns: { username: true, email: true },
      where: eq(usersTable.id, incident.userId),
    });
    if (!user) throw new Error(`User ${incident.userId} not found`);

    const reportId = await reportToNCMEC({
      userId: String(incident.userId),
      username: user.username,
      email: user.email,
      ipAddress: incident.ipAddress,
      uploadedAt: incident.uploadedAt.toISOString(),
      buffer: await readQuarantinedFile(incident.quarantineKey),
      filename: incident.filename,
      additionalInfo: buildNcmecAdditionalInfo(incident),
    });

    await markIncidentSubmitted(incident.id, reportId);
  } catch (error) {
    const attempts = incident.ncmecAttempts + 1;
    const hasGivenUp = attempts >= MAX_NCMEC_ATTEMPTS;
    const retryDelay = Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);

    await db
      .update(childSafetyIncidentsTable)
      .set({
        ncmecAttempts: attempts,
        ncmecStatus: hasGivenUp ? "failed" : "pending",
        ncmecNextAttemptAt: new Date(Date.now() + retryDelay),
        lastError: String(error),
      })
      .where(eq(childSafetyIncidentsTable.id, incident.id));

    if (hasGivenUp)
      await notifyStaff("ncmec_failed", { incidentId: String(incident.id) });
    else
      logger.warn(
        `NCMEC attempt ${attempts} failed for incident ${incident.id}`,
        error,
      );
  }
};

let warnedMissingNcmecCredentials = false;

export const submitPendingIncidents = async () => {
  if (!hasNcmecCredentials()) {
    if (!warnedMissingNcmecCredentials) {
      logger.warn(
        "NCMEC_USER or NCMEC_PASS is not set, incidents stay pending until they are",
      );
      warnedMissingNcmecCredentials = true;
    }
    return 0;
  }

  const now = new Date();
  const claimedIncidents = await db
    .update(childSafetyIncidentsTable)
    .set({ ncmecNextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS) })
    .where(
      and(
        eq(childSafetyIncidentsTable.ncmecStatus, "pending"),
        eq(childSafetyIncidentsTable.isTest, IS_TEST_ENVIRONMENT),
        lte(childSafetyIncidentsTable.ncmecNextAttemptAt, now),
      ),
    )
    .returning();

  for (const incident of claimedIncidents) await submitIncident(incident);

  return claimedIncidents.length;
};

export const purgeExpiredQuarantine = async () => {
  const expiredIncidents = await db
    .select({
      id: childSafetyIncidentsTable.id,
      userId: childSafetyIncidentsTable.userId,
      quarantineKey: childSafetyIncidentsTable.quarantineKey,
    })
    .from(childSafetyIncidentsTable)
    .where(
      and(
        isNotNull(childSafetyIncidentsTable.quarantineKey),
        isNull(childSafetyIncidentsTable.purgedAt),
        eq(childSafetyIncidentsTable.legalHold, false),
        eq(childSafetyIncidentsTable.isTest, IS_TEST_ENVIRONMENT),
        lt(
          childSafetyIncidentsTable.ncmecSubmittedAt,
          new Date(Date.now() - RETENTION_MS),
        ),
      ),
    );

  let purgedCount = 0;

  for (const incident of expiredIncidents) {
    if (!incident.quarantineKey) continue;

    try {
      await quarantineClient.send(
        new DeleteObjectCommand({
          Bucket: quarantineBucketName,
          Key: incident.quarantineKey,
        }),
      );

      await db
        .update(childSafetyIncidentsTable)
        .set({ quarantineKey: null, purgedAt: new Date() })
        .where(eq(childSafetyIncidentsTable.id, incident.id));

      await db.insert(staffActionsTable).values({
        id: BigInt(Snowflake.generate()),
        actorId: BigInt(SYSTEM_ACTOR_ID),
        targetId: incident.userId,
        action: "child_safety.purge" satisfies StaffActionType,
        reason: `Retention ended for incident ${incident.id}`,
      });

      purgedCount++;
    } catch (error) {
      logger.warn(`Purging incident ${incident.id} failed`, error);
    }
  }

  return purgedCount;
};
