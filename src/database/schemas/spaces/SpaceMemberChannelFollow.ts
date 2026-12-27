import {
  bigint,
  boolean,
  index,
  pgTable,
  primaryKey,
  timestamp,
} from "drizzle-orm/pg-core";
import { channelsTable } from "../channel/Channel.ts";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceMemberChannelFollowsTable = pgTable(
  "space_member_channel_follows",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, { onDelete: "cascade" }),
    followed: boolean().notNull(),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId, table.channelId] }),
    index("space_member_channel_follows_user_id_idx").on(table.userId),
    index("space_member_channel_follows_channel_id_idx").on(table.channelId),
  ],
);
