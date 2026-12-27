import type {
  APIAutoModAction,
  APIAutoModTriggerMetadata,
} from "@mutualzz/types";
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceAutoModRulesTable = pgTable(
  "space_automod_rules",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    creatorId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
    }),
    name: varchar({ length: 100 }).notNull(),
    eventType: smallint().notNull(),
    triggerType: smallint().notNull(),
    triggerMetadata: jsonb()
      .$type<APIAutoModTriggerMetadata>()
      .notNull()
      .default({}),
    actions: jsonb().$type<APIAutoModAction[]>().notNull().default([]),
    enabled: boolean().notNull().default(false),
    exemptRoleIds: text().array().notNull().default([]),
    exemptChannelIds: text().array().notNull().default([]),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("space_automod_rules_space_id_idx").on(table.spaceId)],
);
