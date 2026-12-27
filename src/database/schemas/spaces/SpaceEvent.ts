import type { APISpaceEventRecurrence } from "@mutualzz/types";
import {
  bigint,
  index,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { channelsTable } from "../channel/Channel.ts";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceEventsTable = pgTable(
  "space_events",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    creatorId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
    }),
    name: varchar({ length: 100 }).notNull(),
    description: varchar({ length: 1000 }),
    startsAt: timestamp({ mode: "date", withTimezone: true }).notNull(),
    endsAt: timestamp({ mode: "date", withTimezone: true }),
    entityType: smallint().notNull(),
    channelId: bigint({ mode: "bigint" }).references(() => channelsTable.id, {
      onDelete: "cascade",
    }),
    location: varchar({ length: 100 }),
    image: text(),
    status: smallint().notNull().default(1),
    recurrence: jsonb().$type<APISpaceEventRecurrence>(),
    emptySince: timestamp({ mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("space_events_space_status_idx").on(table.spaceId, table.status),
    index("space_events_status_starts_at_idx").on(table.status, table.startsAt),
  ],
);

export const spaceEventInterestsTable = pgTable(
  "space_event_interests",
  {
    eventId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spaceEventsTable.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.userId] }),
    index("space_event_interests_user_id_idx").on(table.userId),
  ],
);
