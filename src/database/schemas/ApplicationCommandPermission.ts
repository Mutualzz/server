import type { CommandPermissionType } from "@mutualzz/types";
import {
  bigint,
  boolean,
  foreignKey,
  pgTable,
  smallint,
  unique,
} from "drizzle-orm/pg-core";
import { applicationCommandsTable } from "./ApplicationCommand";
import { spaceMembersTable } from "./spaces/SpaceMember";

export const applicationCommandPermissionsTable = pgTable(
  "application_command_permissions",
  {
    spaceId: bigint({ mode: "bigint" }).notNull(),
    applicationId: bigint({ mode: "bigint" }).notNull(),
    commandId: bigint({ mode: "bigint" }).references(
      () => applicationCommandsTable.id,
      { onDelete: "cascade", onUpdate: "cascade" },
    ),
    type: smallint().$type<CommandPermissionType>().notNull(),
    targetId: bigint({ mode: "bigint" }).notNull(),
    allow: boolean().notNull(),
  },
  (table) => [
    unique("application_command_permissions_target_unique")
      .on(
        table.spaceId,
        table.applicationId,
        table.commandId,
        table.type,
        table.targetId,
      )
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.spaceId, table.applicationId],
      foreignColumns: [spaceMembersTable.spaceId, spaceMembersTable.userId],
      name: "application_command_permissions_member_fkey",
    }).onDelete("cascade"),
  ],
);
