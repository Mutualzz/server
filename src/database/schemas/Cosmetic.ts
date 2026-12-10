import type { APICosmeticSpec } from "@mutualzz/types";
import { relations } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const cosmeticKindEnum = pgEnum("cosmetic_kind", [
  "decoration",
  "nameplate",
  "profileEffect",
  "profileFrame",
]);
export const cosmeticVisibilityEnum = pgEnum("cosmetic_visibility", [
  "private",
  "public",
]);
export const cosmeticStatusEnum = pgEnum("cosmetic_status", [
  "active",
  "removed",
]);

export const cosmeticsTable = pgTable(
  "cosmetics",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    authorId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    kind: cosmeticKindEnum().notNull(),
    name: text().notNull(),
    description: text(),
    spec: jsonb().$type<APICosmeticSpec>().notNull(),

    visibility: cosmeticVisibilityEnum().notNull().default("private"),
    status: cosmeticStatusEnum().notNull().default("active"),
    useCount: integer().notNull().default(0),
    publishedAt: timestamp({ withTimezone: true, mode: "date" }),
    remixedFromId: bigint({ mode: "bigint" }).references(
      (): AnyPgColumn => cosmeticsTable.id,
      { onDelete: "set null" },
    ),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("cosmetic_author_id_idx").on(table.authorId),
    index("cosmetic_library_idx").on(
      table.kind,
      table.visibility,
      table.status,
    ),
    index("cosmetic_use_count_idx").on(table.useCount),
    index("cosmetic_published_at_idx").on(table.publishedAt),
    index("cosmetic_remixed_from_id_idx").on(table.remixedFromId),
  ],
);

export const cosmeticAssetsTable = pgTable(
  "cosmetic_assets",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    ownerId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    storageKey: text().notNull(),
    contentType: text().notNull(),
    width: integer().notNull(),
    height: integer().notNull(),
    animated: boolean().notNull().default(false),
    size: integer().notNull(),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("cosmetic_asset_owner_id_idx").on(table.ownerId)],
);

export const savedCosmeticsTable = pgTable(
  "saved_cosmetics",
  {
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),

    cosmeticId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => cosmeticsTable.id, { onDelete: "cascade" }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.cosmeticId] }),
    index("saved_cosmetic_cosmetic_id_idx").on(table.cosmeticId),
  ],
);

export const cosmeticRelations = relations(cosmeticsTable, ({ one }) => ({
  author: one(usersTable, {
    fields: [cosmeticsTable.authorId],
    references: [usersTable.id],
  }),
  remixedFrom: one(cosmeticsTable, {
    fields: [cosmeticsTable.remixedFromId],
    references: [cosmeticsTable.id],
  }),
}));

export const cosmeticAssetRelations = relations(
  cosmeticAssetsTable,
  ({ one }) => ({
    owner: one(usersTable, {
      fields: [cosmeticAssetsTable.ownerId],
      references: [usersTable.id],
    }),
  }),
);

export const savedCosmeticRelations = relations(
  savedCosmeticsTable,
  ({ one }) => ({
    user: one(usersTable, {
      fields: [savedCosmeticsTable.userId],
      references: [usersTable.id],
    }),
    cosmetic: one(cosmeticsTable, {
      fields: [savedCosmeticsTable.cosmeticId],
      references: [cosmeticsTable.id],
    }),
  }),
);
