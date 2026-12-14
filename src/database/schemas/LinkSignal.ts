import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users/User";

export type LinkSignalSubjectType = "space" | "user";

export interface LinkSignalDomainCount {
  domain: string;
  count: number;
}

export const linkSignalsTable = pgTable(
  "link_signals",
  {
    subjectType: text().$type<LinkSignalSubjectType>().notNull(),
    subjectId: bigint({ mode: "bigint" }).notNull(),

    total: integer().notNull().default(0),
    bareLinkCount: integer().notNull().default(0),
    authors: integer(),
    topDomains: jsonb().$type<LinkSignalDomainCount[]>().notNull().default([]),

    flagged: boolean().notNull().default(false),
    firstFlaggedAt: timestamp({ withTimezone: true, mode: "date" }),
    computedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),

    reviewedAt: timestamp({ withTimezone: true, mode: "date" }),
    reviewedById: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    reviewedRatio: real(),
  },
  (table) => [
    primaryKey({ columns: [table.subjectType, table.subjectId] }),
    index("link_signals_flagged_idx").on(table.subjectType, table.flagged),
  ],
);
