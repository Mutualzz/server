import {
    bigint,
    boolean,
    doublePrecision,
    index,
    integer,
    pgTable,
    smallint,
    text,
    timestamp,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { usersTable } from "./users/User";
import { spacesTable } from "./spaces/Space";

// TODO: Add sharedWith for author to share if not in space. or if in space they should have manage expression

// If spaceId set the expression belongs to a space
// Otherwise is it belongs to a user
// AuthorId is always set to the user who created the expression, even if it's in a space. This is for permissions and audit purposes.
export const expressionsTable = pgTable(
    "expressions",
    {
        id: bigint({ mode: "bigint" }).primaryKey(),
        type: smallint().notNull(),

        name: text().notNull(),
        assetHash: text().notNull(),

        authorId: bigint({
            mode: "bigint",
        })
            .notNull()
            .references(() => usersTable.id, {
                onDelete: "cascade",
            }),

        spaceId: bigint({
            mode: "bigint",
        }).references(() => spacesTable.id, {
            onDelete: "cascade",
        }),

        flags: bigint({ mode: "bigint" })
            .notNull()
            .default(sql`0`),

        animated: boolean().generatedAlwaysAs(sql`LEFT("assetHash", 2) = 'a_'`),

        description: text(),
        tags: text(),

        volume: doublePrecision(),
        emojiId: bigint({ mode: "bigint" }),
        emojiName: text(),
        durationMs: integer(),

        createdAt: timestamp({ withTimezone: true, mode: "date" })
            .notNull()
            .defaultNow(),
    },
    (table) => [
        index("expression_space_id_idx").on(table.spaceId),
        index("expression_author_id_idx").on(table.authorId),
        index("expression_type_idx").on(table.type),
        index("expression_animated_idx").on(table.animated),
    ],
);

export const expressionRelations = relations(expressionsTable, ({ one }) => ({
    user: one(usersTable, {
        fields: [expressionsTable.authorId],
        references: [usersTable.id],
    }),
    space: one(spacesTable, {
        fields: [expressionsTable.spaceId],
        references: [spacesTable.id],
    }),
}));
