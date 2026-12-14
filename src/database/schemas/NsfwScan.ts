import type {
  APIAttachment,
  NsfwScanStatus,
  NsfwScanTarget,
  SafetyReviewAction,
} from "@mutualzz/types";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users/User";

export type { NsfwScanStatus, NsfwScanTarget };

export const nsfwScansTable = pgTable(
  "nsfw_scans",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    targetType: text().$type<NsfwScanTarget>().notNull(),
    targetId: bigint({ mode: "bigint" }).notNull(),
    itemId: text().notNull(),
    channelId: bigint({ mode: "bigint" }),
    spaceId: bigint({ mode: "bigint" }),
    uploaderId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    objectKey: text().notNull(),
    contentType: text().notNull(),
    sha256: text(),

    status: text().$type<NsfwScanStatus>().notNull().default("queued"),
    highScore: real(),
    nsfwScore: real(),

    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    lastError: text(),

    action: text().$type<SafetyReviewAction>(),
    removedKey: text(),
    filePurgedAt: timestamp({ withTimezone: true, mode: "date" }),
    originalItem: jsonb().$type<APIAttachment>(),

    reviewedById: bigint({ mode: "bigint" }),
    reviewedAt: timestamp({ withTimezone: true, mode: "date" }),

    isTest: boolean().notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("nsfw_scans_queue_idx").on(
      table.status,
      table.isTest,
      table.nextAttemptAt,
    ),
    index("nsfw_scans_sha256_idx").on(table.sha256),
    index("nsfw_scans_target_idx").on(table.targetType, table.targetId),
    index("nsfw_scans_uploader_id_idx").on(table.uploaderId),
  ],
);
