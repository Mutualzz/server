import type { AppealStatus } from "@mutualzz/types";
import { sql } from "drizzle-orm";
import {
    bigint,
    index,
    pgTable,
    text,
    timestamp,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users";
import { spacesTable } from "./Space";

export const spacePartnerApplicationsTable = pgTable(
    "space_partner_applications",
    {
        id: bigint({ mode: "bigint" }).primaryKey(),

        spaceId: bigint({ mode: "bigint" })
            .notNull()
            .references(() => spacesTable.id, { onDelete: "cascade" }),

        userId: bigint({ mode: "bigint" })
            .notNull()
            .references(() => usersTable.id, { onDelete: "cascade" }),

        pitch: text().notNull(),

        status: text().notNull().default("pending").$type<AppealStatus>(),
        staffResponse: text(),

        reviewedById: bigint({ mode: "bigint" }).references(
            () => usersTable.id,
            { onDelete: "set null" },
        ),
        reviewedAt: timestamp({ withTimezone: true, mode: "date" }),

        createdAt: timestamp({ withTimezone: true, mode: "date" })
            .notNull()
            .defaultNow(),
    },
    (table) => [
        index("space_partner_application_space_id_idx").on(table.spaceId),
        index("space_partner_application_status_idx").on(table.status),
        uniqueIndex("space_partner_application_pending_uq")
            .on(table.spaceId)
            .where(sql`${table.status} = 'pending'`),
    ],
);
