import { relations } from "drizzle-orm";
import {
  bigint,
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type {
  APIProfileBlock,
  APIProfileMobileLayoutEntry,
  APIProfileMusic,
  APIProfileTheme,
  APIDisplayNameStyle,
  APITypingEmojis,
  TypingEmojiAnimation,
  ProfileBackgroundImageFit,
  APIBadgeSettings,
} from "@mutualzz/types";
import { usersTable } from "./User";

export const userProfilesTable = pgTable("user_profiles", {
  userId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => usersTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),

  configured: boolean().notNull().default(false),

  backgroundColor: text(),
  backgroundImage: text(),
  backgroundImageFit: text().$type<ProfileBackgroundImageFit | null>(),
  banner: text(),
  bio: text(),
  pageFontFamily: text(),
  theme: jsonb().$type<APIProfileTheme | null>(),
  displayNameStyle: jsonb().$type<APIDisplayNameStyle | null>(),
  typingEmojis: jsonb().$type<APITypingEmojis | null>(),
  typingEmojiAnimation: text().$type<TypingEmojiAnimation>(),
  typingText: text(),
  badgeSettings: jsonb().$type<APIBadgeSettings | null>(),

  profileMusic: jsonb().$type<APIProfileMusic | null>(),

  blocks: jsonb().$type<APIProfileBlock[]>().notNull().default([]),

  mobileLayout: jsonb()
    .$type<APIProfileMobileLayoutEntry[]>()
    .notNull()
    .default([]),

  updatedAt: timestamp({ withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const userProfileRelations = relations(userProfilesTable, ({ one }) => ({
  user: one(usersTable, {
    fields: [userProfilesTable.userId],
    references: [usersTable.id],
  }),
}));
