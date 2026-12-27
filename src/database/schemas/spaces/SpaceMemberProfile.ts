import {
  bigint,
  foreignKey,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type {
  APIBadgeSettings,
  APIDisplayNameStyle,
  APITypingEmojis,
  TypingEmojiAnimation,
  APIProfileMobileLayoutEntry,
  APIProfileBlock,
  APIProfileMusic,
  APIProfileTheme,
  ProfileBackgroundImageFit,
} from "@mutualzz/types";
import { spaceMembersTable } from "./SpaceMember";

export const spaceMemberProfilesTable = pgTable(
  "space_member_profiles",
  {
    spaceId: bigint({ mode: "bigint" }).notNull(),
    userId: bigint({ mode: "bigint" }).notNull(),

    backgroundColor: text(),
    backgroundImage: text(),
    backgroundImageFit: text().$type<ProfileBackgroundImageFit | null>(),
    pageFontFamily: text(),
    theme: jsonb().$type<APIProfileTheme | null>(),
    displayNameStyle: jsonb().$type<APIDisplayNameStyle | null>(),
    typingEmojis: jsonb().$type<APITypingEmojis | null>(),
    typingEmojiAnimation: text().$type<TypingEmojiAnimation>(),
    typingText: text(),
    badgeSettings: jsonb().$type<APIBadgeSettings | null>(),
    profileMusic: jsonb().$type<APIProfileMusic | null>(),
    blocks: jsonb().$type<APIProfileBlock[] | null>(),
    mobileLayout: jsonb().$type<APIProfileMobileLayoutEntry[] | null>(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId] }),
    foreignKey({
      columns: [table.spaceId, table.userId],
      foreignColumns: [spaceMembersTable.spaceId, spaceMembersTable.userId],
      name: "space_member_profiles_member_fkey",
    }).onDelete("cascade"),
  ],
);
