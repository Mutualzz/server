import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  smallint,
  text,
} from "drizzle-orm/pg-core";
import { channelsTable } from "./Channel";

export const channelForumSettingsTable = pgTable("channel_forum_settings", {
  channelId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => channelsTable.id, { onDelete: "cascade" }),

  defaultReactionEmojiId: bigint({ mode: "bigint" }),
  defaultReactionEmojiName: text(),

  defaultSortOrder: smallint().notNull().default(0),
  defaultLayout: smallint().notNull().default(0),
  defaultThreadRateLimitPerUser: integer().notNull().default(0),
});

export const channelForumTagsTable = pgTable(
  "channel_forum_tags",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, { onDelete: "cascade" }),

    name: text().notNull(),
    emojiId: bigint({ mode: "bigint" }),
    emojiName: text(),
    moderated: boolean().notNull().default(false),
    position: smallint().notNull().default(0),
  },
  (table) => [index("forum_tag_channel_idx").on(table.channelId)],
);
