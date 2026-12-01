import { relations } from "drizzle-orm";
import {
  bigint,
  index,
  pgTable,
  primaryKey,
  timestamp,
} from "drizzle-orm/pg-core";
import { messagesTable } from "./message";
import { usersTable } from "./users/User";

export const mentionDismissalsTable = pgTable(
  "mention_dismissals",
  {
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    messageId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => messagesTable.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.messageId] }),
    index("mention_dismissals_message_id_idx").on(table.messageId),
  ],
);

export const mentionDismissalRelations = relations(
  mentionDismissalsTable,
  ({ one }) => ({
    user: one(usersTable, {
      fields: [mentionDismissalsTable.userId],
      references: [usersTable.id],
    }),
    message: one(messagesTable, {
      fields: [mentionDismissalsTable.messageId],
      references: [messagesTable.id],
    }),
  }),
);
