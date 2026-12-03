import {
  bigint,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceDiscordImportsTable = pgTable(
  "space_discord_imports",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    discordGuildId: bigint({ mode: "bigint" }).notNull(),

    guildName: text().notNull(),

    importedById: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    lastImportedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.spaceId, table.discordGuildId] })],
);
