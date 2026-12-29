import { bigint, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { applicationsTable } from "./Application";
import { relations, sql } from "drizzle-orm";

export const applicationBotsTable = pgTable("application_bots", {
  applicationId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => applicationsTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),

  tokenHash: text().notNull().unique(),
  flags: bigint({ mode: "bigint" })
    .notNull()
    .default(sql`0`),
  defaultPermissions: bigint({ mode: "bigint" })
    .notNull()
    .default(sql`0`),
  spaceLimit: integer().notNull().default(100),

  createdAt: timestamp({ withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),

  updatedAt: timestamp({ withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const applicationBotRelations = relations(
  applicationBotsTable,
  ({ one }) => ({
    application: one(applicationsTable, {
      fields: [applicationBotsTable.applicationId],
      references: [applicationsTable.id],
    }),
  }),
);
