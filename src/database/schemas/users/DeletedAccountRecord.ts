import { bigint, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const deletedAccountRecordsTable = pgTable(
  "deleted_account_records",
  {
    userId: bigint({ mode: "bigint" }).primaryKey(),
    username: text().notNull(),
    email: text().notNull(),
    accountCreatedAt: timestamp().notNull(),
    deletedAt: timestamp().notNull().defaultNow(),
    expiresAt: timestamp().notNull(),
  },
  (t) => [index("deleted_account_record_expires_at_idx").on(t.expiresAt)],
);
