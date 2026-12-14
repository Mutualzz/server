import type {
  APIBadgeSettings,
  APIDisplayNameStyle,
  APIEquippedCosmetics,
  APITypingEmojis,
  TypingEmojiAnimation,
  APIPrivateUser,
} from "@mutualzz/types";
import { sql } from "drizzle-orm";
import {
  bigint,
  date,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

interface DefaultAvatar {
  type: number;
  color?: string | null;
}

export const usersTable = pgTable(
  "users",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    username: text().notNull().unique(),
    email: text().notNull().unique(),
    accentColor: text().notNull(),
    globalName: text(),
    pronouns: text(),
    displayNameStyle: jsonb().$type<APIDisplayNameStyle | null>(),
    typingEmojis: jsonb().$type<APITypingEmojis | null>(),
    typingEmojiAnimation: text().$type<TypingEmojiAnimation>(),
    typingText: text(),
    badgeSettings: jsonb().$type<APIBadgeSettings | null>(),
    equippedCosmetics: jsonb().$type<APIEquippedCosmetics | null>(),

    defaultAvatar: jsonb().$type<DefaultAvatar>().notNull(),
    avatar: text(),
    previousAvatars: text().array().default([]).notNull(),

    dateOfBirth: date().notNull(),

    ageVerifiedAt: timestamp(),
    ageVerificationProvider: text(),
    ageVerificationRef: text(),

    hash: text().notNull(),

    discordId: bigint({ mode: "bigint" }),

    flags: bigint("flags", { mode: "bigint" })
      .notNull()
      .default(sql`0`),

    restrictedUntil: timestamp(),
    restrictionReason: text(),
    lastSeenAt: timestamp(),
    deletionScheduledAt: timestamp(),

    createdAt: timestamp().notNull().defaultNow(),
    updatedAt: timestamp()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("user_created_at_idx").on(table.createdAt),
    index("user_deletion_scheduled_at_idx")
      .on(table.deletionScheduledAt)
      .where(sql`${table.deletionScheduledAt} is not null`),
    uniqueIndex("user_discord_id_idx")
      .on(table.discordId)
      .where(sql`${table.discordId} is not null`),
  ],
);

export const toPublicUser = (user: APIPrivateUser) => {
  if ("hash" in user) delete user.hash;
  const {
    dateOfBirth,
    previousAvatars,
    email,
    restrictedUntil,
    restrictionReason,
    lastSeenAt,
    deletionScheduledAt,
    discordId,
    ageVerifiedAt,
    ageVerificationProvider,
    ageVerificationRef,
    ...publicUser
  } = user as APIPrivateUser & {
    deletionScheduledAt?: Date | null;
    ageVerifiedAt?: Date | null;
    ageVerificationProvider?: string | null;
    ageVerificationRef?: string | null;
  };
  return publicUser;
};

export const toSelfUser = (user: APIPrivateUser) => ({
  ...toPublicUser({ ...user }),
  discordId: user.discordId ?? null,
});
