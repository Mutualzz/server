import {
  bigint,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export type StorageDeletionTarget =
  | "message"
  | "post"
  | "scheduled_message"
  | "interaction";

export const storageDeletionsTable = pgTable(
  "storage_deletions",
  {
    folderId: text().primaryKey(),
    targetType: text().$type<StorageDeletionTarget>().notNull(),
    targetId: bigint({ mode: "bigint" }).notNull(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("storage_deletions_next_attempt_at_idx").on(table.nextAttemptAt),
  ],
);
