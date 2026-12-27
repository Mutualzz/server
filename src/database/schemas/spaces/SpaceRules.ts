import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { spacesTable } from "./Space";

export const spaceRulesTable = pgTable("space_rules", {
  spaceId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => spacesTable.id, { onDelete: "cascade" }),
  rules: text().array().notNull().default([]),
  updatedAt: timestamp({ mode: "date", withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
