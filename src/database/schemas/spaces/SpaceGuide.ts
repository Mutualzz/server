import {
  bigint,
  boolean,
  index,
  integer,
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

export const spaceGuideTable = pgTable("space_guide", {
  spaceId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => spacesTable.id, { onDelete: "cascade" }),
  enabled: boolean().notNull().default(false),
  welcomeAuthorId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
    onDelete: "set null",
  }),
  welcomeMessage: varchar({ length: 300 }).notNull().default(""),
  updatedAt: timestamp({ mode: "date", withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const spaceGuideTodosTable = pgTable(
  "space_guide_todos",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    title: varchar({ length: 60 }).notNull(),
    action: smallint().notNull().default(0),
    emojiUnicode: text(),
    emojiId: bigint({ mode: "bigint" }),
  },
  (table) => [
    index("space_guide_todos_space_id_idx").on(table.spaceId),
    index("space_guide_todos_channel_id_idx").on(table.channelId),
  ],
);

export const spaceGuideResourcesTable = pgTable(
  "space_guide_resources",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    title: varchar({ length: 60 }).notNull(),
    description: varchar({ length: 200 }),
    image: text(),
  },
  (table) => [index("space_guide_resources_space_id_idx").on(table.spaceId)],
);

export const spaceMemberGuideTodosTable = pgTable(
  "space_member_guide_todos",
  {
    todoId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spaceGuideTodosTable.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    completedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.todoId, table.userId] }),
    index("space_member_guide_todos_space_user_idx").on(
      table.spaceId,
      table.userId,
    ),
  ],
);
