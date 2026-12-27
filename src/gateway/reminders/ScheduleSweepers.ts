import { fireDueReminders } from "@mutualzz/util/Reminders";
import { sendDueScheduledMessages } from "@mutualzz/util/messages/scheduledMessages";
import { deleteExpiredNotifications } from "@mutualzz/util/notifications";
import { leaveAbandonedDiscordImportGuilds } from "@mutualzz/util/DiscordImport";
import {
  deleteExpiredAccountRecords,
  purgeScheduledAccountDeletions,
} from "@mutualzz/util/accountDeletion";
import { deleteQueuedStorage } from "@mutualzz/util/storageDeletions";
import { archiveExpiredThreads } from "@mutualzz/util/threads";
import { deleteExpiredSpaceAuditEntries } from "@mutualzz/util/spaceAuditLog";
import { deleteExpiredSpaceInsightEvents } from "@mutualzz/util/spaceInsights";
import {
  deleteExpiredSpaceInsightRollups,
  runSpaceInsightsRollup,
} from "@mutualzz/util/spaceInsightsRollup";
import { sweepSpaceEvents } from "@mutualzz/util/spaceEvents";
import { startSweeper } from "../util/Sweeper";

const SWEEP_EVERY_MS = 5_000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;
const DISCORD_IMPORT_LEAVE_EVERY_MS = 60_000;
const STORAGE_DELETION_EVERY_MS = 15_000;
const ACCOUNT_PURGE_EVERY_MS = 10 * 60 * 1000;
const THREAD_ARCHIVE_EVERY_MS = 60_000;
const SPACE_EVENT_SWEEP_EVERY_MS = 15_000;
const SPACE_INSIGHTS_ROLLUP_EVERY_MS = 15 * 60 * 1000;

let started = false;

export const startScheduleSweepers = () => {
  if (started) return;
  started = true;

  startSweeper("ReminderSweeper", SWEEP_EVERY_MS, fireDueReminders);
  startSweeper(
    "ScheduledMessageSweeper",
    SWEEP_EVERY_MS,
    sendDueScheduledMessages,
  );
  startSweeper(
    "NotificationCleanup",
    CLEANUP_EVERY_MS,
    deleteExpiredNotifications,
  );
  startSweeper(
    "DiscordImportLeaveSweeper",
    DISCORD_IMPORT_LEAVE_EVERY_MS,
    leaveAbandonedDiscordImportGuilds,
  );
  startSweeper(
    "AccountDeletionPurge",
    ACCOUNT_PURGE_EVERY_MS,
    purgeScheduledAccountDeletions,
  );
  startSweeper(
    "ThreadArchiveSweeper",
    THREAD_ARCHIVE_EVERY_MS,
    archiveExpiredThreads,
  );
  startSweeper(
    "SpaceEventSweeper",
    SPACE_EVENT_SWEEP_EVERY_MS,
    sweepSpaceEvents,
  );
  startSweeper(
    "DeletedAccountRecordCleanup",
    CLEANUP_EVERY_MS,
    deleteExpiredAccountRecords,
  );
  startSweeper(
    "SpaceAuditLogCleanup",
    CLEANUP_EVERY_MS,
    deleteExpiredSpaceAuditEntries,
  );
  startSweeper(
    "SpaceInsightsCleanup",
    CLEANUP_EVERY_MS,
    deleteExpiredSpaceInsightEvents,
  );
  startSweeper(
    "SpaceInsightsRollupCleanup",
    CLEANUP_EVERY_MS,
    deleteExpiredSpaceInsightRollups,
  );
  startSweeper(
    "SpaceInsightsRollup",
    SPACE_INSIGHTS_ROLLUP_EVERY_MS,
    runSpaceInsightsRollup,
  );

  if (process.env.NODE_ENV === "development") return;

  startSweeper(
    "StorageDeletionSweeper",
    STORAGE_DELETION_EVERY_MS,
    deleteQueuedStorage,
  );
};
