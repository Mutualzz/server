import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import type { APIRoleStyle } from "@mutualzz/types";
import { spacesTable } from "./Space";
import { spaceMembersTable } from "./SpaceMember";

export const rolesTable = pgTable(
  "roles",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    name: text().notNull(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
      }),

    hoist: boolean().notNull().default(false),
    allow: bigint("allow", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    deny: bigint("deny", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    position: smallint().notNull().default(0),
    color: text().notNull().default(`#99aab5`),
    icon: text(),
    unicodeEmoji: text(),
    style: jsonb().$type<APIRoleStyle>(),
    mentionable: boolean().notNull().default(false),
    botUserId: bigint({ mode: "bigint" }),
    flags: bigint("flags", { mode: "bigint" })
      .notNull()
      .default(sql`0`),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("roles_space_id_idx").on(table.spaceId),
    index("roles_position_idx").on(table.position),
    index("roles_created_at_idx").on(table.createdAt),
    unique("roles_space_bot_unique").on(table.spaceId, table.botUserId),
    foreignKey({
      columns: [table.spaceId, table.botUserId],
      foreignColumns: [spaceMembersTable.spaceId, spaceMembersTable.userId],
      name: "roles_bot_member_fkey",
    }).onDelete("cascade"),
  ],
);
