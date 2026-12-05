import { relations } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const fontLicenseKindEnum = pgEnum("font_license_kind", [
  "unknown",
  "ofl",
  "apache",
  "ufl",
  "cc0",
  "owned",
]);
export const fontVisibilityEnum = pgEnum("font_visibility", [
  "private",
  "public",
]);
export const fontStatusEnum = pgEnum("font_status", ["active", "removed"]);

export const fontsTable = pgTable(
  "fonts",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    ownerId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    hash: text().notNull(),
    ext: text().notNull(),
    storageKey: text().notNull(),

    displayName: text().notNull(),
    familyName: text(),

    restricted: boolean().notNull().default(false),
    licenseKind: fontLicenseKindEnum().notNull().default("unknown"),
    licenseDeclared: boolean().notNull().default(false),
    licenseUrl: text(),
    licenseText: text(),

    visibility: fontVisibilityEnum().notNull().default("private"),
    status: fontStatusEnum().notNull().default("active"),
    useCount: integer().notNull().default(0),
    publishedAt: timestamp({ withTimezone: true, mode: "date" }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("font_owner_file_uq").on(table.ownerId, table.hash, table.ext),
    index("font_owner_id_idx").on(table.ownerId),
    index("font_library_idx").on(table.visibility, table.status),
    index("font_use_count_idx").on(table.useCount),
  ],
);

export const savedFontsTable = pgTable(
  "saved_fonts",
  {
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),

    fontId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => fontsTable.id, { onDelete: "cascade" }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.fontId] }),
    index("saved_font_font_id_idx").on(table.fontId),
  ],
);

export const fontRelations = relations(fontsTable, ({ one }) => ({
  owner: one(usersTable, {
    fields: [fontsTable.ownerId],
    references: [usersTable.id],
  }),
}));
