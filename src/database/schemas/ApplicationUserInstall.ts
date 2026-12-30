import { relations } from "drizzle-orm";
import {
  bigint,
  index,
  pgTable,
  primaryKey,
  timestamp,
} from "drizzle-orm/pg-core";
import { applicationBotsTable } from "./ApplicationBot";
import { usersTable } from "./users/User";

export const applicationUserInstallsTable = pgTable(
  "application_user_installs",
  {
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    applicationId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => applicationBotsTable.applicationId, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.applicationId] }),
    index("application_user_installs_application_idx").on(table.applicationId),
  ],
);

export const applicationUserInstallRelations = relations(
  applicationUserInstallsTable,
  ({ one }) => ({
    bot: one(applicationBotsTable, {
      fields: [applicationUserInstallsTable.applicationId],
      references: [applicationBotsTable.applicationId],
    }),
  }),
);
