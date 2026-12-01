import {
  bigint,
  foreignKey,
  index,
  jsonb,
  pgTable,
  serial,
  timestamp,
} from "drizzle-orm/pg-core";
import type { APISpaceMemberProfileSnapshot } from "@mutualzz/types";
import { spaceMembersTable } from "./SpaceMember";

export const spaceMemberProfileVersionsTable = pgTable(
  "space_member_profile_versions",
  {
    id: serial().primaryKey(),
    spaceId: bigint({ mode: "bigint" }).notNull(),
    userId: bigint({ mode: "bigint" }).notNull(),
    snapshot: jsonb().$type<APISpaceMemberProfileSnapshot>().notNull(),
    savedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("space_member_profile_versions_member_saved_idx").on(
      table.spaceId,
      table.userId,
      table.savedAt,
    ),
    foreignKey({
      columns: [table.spaceId, table.userId],
      foreignColumns: [spaceMembersTable.spaceId, spaceMembersTable.userId],
      name: "space_member_profile_versions_member_fkey",
    }).onDelete("cascade"),
  ],
);
