import { db, spaceAuditLogTable } from "@mutualzz/database";
import type {
  APISpaceAuditLogChange,
  Snowflake as SnowflakeId,
  SpaceAuditLogAction,
} from "@mutualzz/types";
import { auditLogReasonHeader } from "@mutualzz/validators";
import { lt } from "drizzle-orm";
import type { Request } from "express";
import { fireAndForget } from "./fireAndForget";
import { Snowflake } from "./Snowflake";
import { toAuditMetadata } from "./spaceAuditChanges";

export {
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  toAuditValue,
} from "./spaceAuditChanges";

export const SPACE_AUDIT_LOG_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

export interface SpaceAuditEntry {
  spaceId: SnowflakeId | bigint;
  actorId: SnowflakeId | bigint | null;
  action: SpaceAuditLogAction;
  targetId?: string | bigint | null;
  changes?: APISpaceAuditLogChange[];
  metadata?: Record<string, unknown>;
  reason?: string | null;
}

export const auditReason = (req: Request) =>
  auditLogReasonHeader.parse(req.get("X-Audit-Log-Reason")) ?? null;

export const insertSpaceAudit = async (entry: SpaceAuditEntry) => {
  await db.insert(spaceAuditLogTable).values({
    id: BigInt(Snowflake.generate()),
    spaceId: BigInt(entry.spaceId),
    actorId: entry.actorId === null ? null : BigInt(entry.actorId),
    action: entry.action,
    targetId: entry.targetId == null ? null : String(entry.targetId),
    changes: entry.changes ?? [],
    metadata: toAuditMetadata(entry.metadata ?? {}),
    reason: entry.reason ?? null,
  });
};

export const recordSpaceAudit = (entry: SpaceAuditEntry) => {
  if (entry.action.endsWith(".update") && entry.changes?.length === 0) return;

  fireAndForget(() => insertSpaceAudit(entry), {
    label: `audit:${entry.action}`,
    meta: { spaceId: String(entry.spaceId) },
  });
};

export const deleteExpiredSpaceAuditEntries = async () => {
  const removed = await db
    .delete(spaceAuditLogTable)
    .where(
      lt(
        spaceAuditLogTable.createdAt,
        new Date(Date.now() - SPACE_AUDIT_LOG_RETENTION_MS),
      ),
    )
    .returning({ id: spaceAuditLogTable.id });
  return removed.length;
};
