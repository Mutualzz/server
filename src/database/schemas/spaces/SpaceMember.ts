import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users";
import { spacesTable } from "./Space";
import type {
  APIDisplayNameStyle,
  APIEquippedCosmetics,
  APITypingEmojis,
  TypingEmojiAnimation,
} from "@mutualzz/types";

export const spaceMembersTable = pgTable(
  "space_members",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
      }),

    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
      }),

    nickname: text(),
    avatar: text(),
    banner: text(),
    bio: text(),
    pronouns: text(),
    displayNameStyle: jsonb().$type<APIDisplayNameStyle | null>(),
    typingEmojis: jsonb().$type<APITypingEmojis | null>(),
    typingEmojiAnimation: text().$type<TypingEmojiAnimation>(),
    typingText: text(),
    equippedCosmetics: jsonb().$type<APIEquippedCosmetics | null>(),

    flags: bigint("flags", { mode: "bigint" })
      .notNull()
      .default(sql`0`),

    timeoutUntil: timestamp({ withTimezone: true, mode: "date" }),

    joinedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId] }),
    index("space_members_space_id_idx").on(table.spaceId),
    index("space_members_user_id_idx").on(table.userId),
    index("space_members_joined_at_idx").on(table.joinedAt),
  ],
);
