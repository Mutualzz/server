import type {
  APISpaceAuditLogChange,
  SpaceAuditLogAction,
  SpaceAuditLogValue,
} from "@mutualzz/types";
import {
  bigint,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceAuditLogTable = pgTable(
  "space_audit_log",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),

    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    actorId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),

    action: text().notNull().$type<SpaceAuditLogAction>(),
    targetId: text(),
    changes: jsonb().$type<APISpaceAuditLogChange[]>().notNull().default([]),
    metadata: jsonb()
      .$type<Record<string, SpaceAuditLogValue>>()
      .notNull()
      .default({}),
    reason: text(),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("space_audit_log_space_id_idx").on(table.spaceId, table.id),
    index("space_audit_log_space_actor_idx").on(
      table.spaceId,
      table.actorId,
      table.id,
    ),
    index("space_audit_log_space_action_idx").on(
      table.spaceId,
      table.action,
      table.id,
    ),
    index("space_audit_log_created_at_idx").on(table.createdAt),
  ],
);
