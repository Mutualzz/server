import { db, reportsTable, storageDeletionsTable } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { deleteStoragePrefix } from "./storage.ts";

const BATCH_SIZE = 100;
const CONCURRENT_DELETIONS = 5;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;

const logger = new Logger({ tag: "StorageDeletions" });

type StorageDeletion = typeof storageDeletionsTable.$inferSelect;

const hasPendingReport = sql`exists (
  select 1 from ${reportsTable}
  where ${reportsTable.targetType} = ${storageDeletionsTable.targetType}
  and ${reportsTable.targetId} = ${storageDeletionsTable.targetId}
  and ${reportsTable.status} = 'pending'
)`;

const deleteFolder = async ({ folderId, attempts }: StorageDeletion) => {
  const isThisFolder = eq(storageDeletionsTable.folderId, folderId);

  try {
    if (!/^\d+$/.test(folderId))
      throw new Error(`Refusing to delete folder "${folderId}"`);

    await deleteStoragePrefix(`attachments/${folderId}/`);
    await db.delete(storageDeletionsTable).where(isThisFolder);
  } catch (error) {
    logger.warn(`Failed to delete attachments of ${folderId}`, error);

    const retryDelay = Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
    await db
      .update(storageDeletionsTable)
      .set({
        attempts: attempts + 1,
        nextAttemptAt: new Date(Date.now() + retryDelay),
      })
      .where(isThisFolder);
  }
};

export const deleteQueuedStorage = async () => {
  let processedCount = 0;
  let batch: StorageDeletion[];

  do {
    batch = await db
      .select()
      .from(storageDeletionsTable)
      .where(
        and(
          lte(storageDeletionsTable.nextAttemptAt, new Date()),
          sql`not ${hasPendingReport}`,
        ),
      )
      .orderBy(asc(storageDeletionsTable.nextAttemptAt))
      .limit(BATCH_SIZE);

    for (let i = 0; i < batch.length; i += CONCURRENT_DELETIONS)
      await Promise.all(
        batch.slice(i, i + CONCURRENT_DELETIONS).map(deleteFolder),
      );

    processedCount += batch.length;
  } while (batch.length === BATCH_SIZE);

  return processedCount;
};
