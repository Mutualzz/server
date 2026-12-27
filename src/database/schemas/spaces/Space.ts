import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { type APISpaceTrait, type APISpaceLink } from "@mutualzz/types";
import { usersTable } from "../users";

export const spacesTable = pgTable(
  "spaces",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    name: text().notNull(),
    ownerId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id),

    description: text(),
    icon: text(),
    banner: text(),
    bannerColor: text(),
    inviteBackground: text(),
    guideBanner: text(),
    locale: text(),
    traits: jsonb().$type<APISpaceTrait[]>().notNull().default([]),
    links: jsonb().$type<APISpaceLink[]>().notNull().default([]),
    gameIds: text().array().notNull().default([]),
    showLinks: boolean().notNull().default(true),
    themeId: text(),

    vanityCode: text().unique(),
    vanityUses: integer().default(0).notNull(),
    vanityChannelId: bigint({ mode: "bigint" }),

    systemChannelId: bigint({ mode: "bigint" }),
    rulesChannelId: bigint({ mode: "bigint" }),
    rulesScreeningEnabled: boolean().notNull().default(false),
    systemChannelFlags: integer().notNull().default(0),
    verificationLevel: smallint().notNull().default(0),
    defaultNotificationLevel: smallint().notNull().default(1),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),

    flags: bigint("flags", { mode: "bigint" })
      .notNull()
      .default(sql`0`),

    memberCount: integer().default(0).notNull(),

    nsfw: boolean().notNull().default(false),
  },
  (table) => [
    index("space_owner_id_idx").on(table.ownerId),
    index("space_created_at_idx").on(table.createdAt),
    index("space_game_ids_idx").using("gin", table.gameIds),
  ],
);
