import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { channelsTable } from "./Channel";
import { usersTable } from "../users/User";

export const channelThreadMetadataTable = pgTable(
  "channel_thread_metadata",
  {
    channelId: bigint({ mode: "bigint" })
      .primaryKey()
      .references(() => channelsTable.id, { onDelete: "cascade" }),

    ownerId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
    }),

    starterMessageId: bigint({ mode: "bigint" }),

    archived: boolean().notNull().default(false),
    archivedAt: timestamp({ withTimezone: true, mode: "date" }),
    autoArchiveMinutes: integer().notNull().default(1440),
    locked: boolean().notNull().default(false),
    invitable: boolean().notNull().default(true),

    messageCount: integer().notNull().default(0),
    memberCount: integer().notNull().default(0),

    lastActivityAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    appliedTagIds: bigint({ mode: "bigint" }).array().notNull().default([]),
  },
  (table) => [
    uniqueIndex("thread_starter_message_uq").on(table.starterMessageId),
    index("thread_applied_tags_idx").using("gin", table.appliedTagIds),
    index("thread_archived_activity_idx").on(
      table.archived,
      table.lastActivityAt,
    ),
  ],
);

export const channelThreadMembersTable = pgTable(
  "channel_thread_members",
  {
    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, { onDelete: "cascade" }),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),

    joinedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.userId] }),
    index("thread_member_user_idx").on(table.userId),
  ],
);
