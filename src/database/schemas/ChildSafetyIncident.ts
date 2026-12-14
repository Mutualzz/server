import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users/User";

export type ChildSafetyDetector = "arachnid" | "photodna";
export type NcmecStatus = "pending" | "submitted" | "failed";

export const childSafetyIncidentsTable = pgTable(
  "child_safety_incidents",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    ipAddress: text().notNull(),
    uploadedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),

    filename: text().notNull(),
    mimeType: text().notNull(),
    sha256: text().notNull(),

    route: text().notNull(),
    spaceId: bigint({ mode: "bigint" }),
    channelId: bigint({ mode: "bigint" }),
    postId: bigint({ mode: "bigint" }),

    detector: text().$type<ChildSafetyDetector>().notNull(),
    isTest: boolean().notNull(),
    quarantineKey: text(),

    ncmecReportId: text(),
    ncmecStatus: text().$type<NcmecStatus>().notNull().default("pending"),
    ncmecAttempts: integer().notNull().default(0),
    ncmecSubmittedAt: timestamp({ withTimezone: true, mode: "date" }),
    ncmecNextAttemptAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    lastError: text(),

    legalHold: boolean().notNull().default(false),
    legalHoldReason: text(),
    purgedAt: timestamp({ withTimezone: true, mode: "date" }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("child_safety_incidents_user_id_idx").on(table.userId),
    index("child_safety_incidents_space_id_idx").on(table.spaceId),
    index("child_safety_incidents_ncmec_status_idx").on(table.ncmecStatus),
  ],
);
