import { bigint, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { spacesTable } from "../spaces/Space";
import { usersTable } from "./User";

export const staffNotesTable = pgTable(
    "staff_notes",
    {
        id: bigint({ mode: "bigint" }).primaryKey(),

        targetId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
            onDelete: "cascade",
            onUpdate: "cascade",
        }),

        spaceId: bigint({ mode: "bigint" }).references(() => spacesTable.id, {
            onDelete: "cascade",
            onUpdate: "cascade",
        }),

        authorId: bigint({ mode: "bigint" })
            .notNull()
            .references(() => usersTable.id, {
                onDelete: "cascade",
                onUpdate: "cascade",
            }),

        content: text().notNull(),

        createdAt: timestamp().notNull().defaultNow(),
    },
    (table) => [
        index("staff_note_target_id_idx").on(table.targetId),
        index("staff_note_space_id_idx").on(table.spaceId),
    ],
);
