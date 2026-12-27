import type { SpaceJoinSource, SpaceMemberEventType } from "@mutualzz/types";
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceMemberEventsTable = pgTable(
  "space_member_events",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    type: smallint().notNull().$type<SpaceMemberEventType>(),
    source: smallint().$type<SpaceJoinSource>(),
    inviteCode: text(),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("space_member_events_space_created_idx").on(
      table.spaceId,
      table.createdAt,
    ),
    index("space_member_events_space_user_idx").on(
      table.spaceId,
      table.userId,
      table.createdAt,
    ),
    index("space_member_events_created_at_idx").on(table.createdAt),
  ],
);

export const spaceVoiceSessionsTable = pgTable(
  "space_voice_sessions",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    channelId: bigint({ mode: "bigint" }).notNull(),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    startedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
    endedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    index("space_voice_sessions_space_ended_idx").on(
      table.spaceId,
      table.endedAt,
    ),
    index("space_voice_sessions_ended_at_idx").on(table.endedAt),
  ],
);

export const spaceVisitsTable = pgTable(
  "space_visits",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    day: date({ mode: "string" }).notNull(),
    channelsViewed: integer().notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.day, table.userId] }),
    index("space_visits_day_idx").on(table.day),
  ],
);

export const spaceInsightsDailyTable = pgTable(
  "space_insights_daily",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    day: date({ mode: "string" }).notNull(),
    members: integer().notNull().default(0),
    joins: integer().notNull().default(0),
    leaves: integer().notNull().default(0),
    kicks: integer().notNull().default(0),
    bans: integer().notNull().default(0),
    messages: integer().notNull().default(0),
    communicators: integer().notNull().default(0),
    visitors: integer().notNull().default(0),
    voiceMinutes: integer().notNull().default(0),
    voiceMembers: integer().notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.day] }),
    index("space_insights_daily_day_idx").on(table.day),
  ],
);

export const spaceInsightsChannelDailyTable = pgTable(
  "space_insights_channel_daily",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    channelId: bigint({ mode: "bigint" }).notNull(),
    day: date({ mode: "string" }).notNull(),
    messages: integer().notNull().default(0),
    talkers: integer().notNull().default(0),
    voiceMinutes: integer().notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.day, table.channelId] }),
    index("space_insights_channel_daily_day_idx").on(table.day),
  ],
);

export const spaceInsightsRollupDaysTable = pgTable(
  "space_insights_rollup_days",
  {
    day: date({ mode: "string" }).primaryKey(),
    complete: boolean().notNull(),
    rolledUpAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);
