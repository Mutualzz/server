import {
  type APIApplicationCommandOptions,
  ApplicationCommandType,
  type ApplicationIntegrationType,
  type CommandLocalizations,
  type InteractionContextType,
} from "@mutualzz/types";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { applicationBotsTable } from "./ApplicationBot";
import { spaceMembersTable } from "./spaces/SpaceMember";

export const applicationCommandsTable = pgTable(
  "application_commands",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    applicationId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => applicationBotsTable.applicationId, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),

    spaceId: bigint({ mode: "bigint" }),

    type: smallint()
      .$type<ApplicationCommandType>()
      .notNull()
      .default(ApplicationCommandType.Slash),
    name: text().notNull(),
    nameLocalizations: jsonb()
      .$type<CommandLocalizations>()
      .notNull()
      .default({}),
    description: text().notNull(),
    descriptionLocalizations: jsonb()
      .$type<CommandLocalizations>()
      .notNull()
      .default({}),
    options: jsonb()
      .$type<APIApplicationCommandOptions>()
      .notNull()
      .default([]),
    defaultPermissions: bigint({ mode: "bigint" })
      .notNull()
      .default(sql`0`),
    nsfw: boolean().notNull().default(false),
    confirm: boolean().notNull().default(false),
    cooldown: integer().notNull().default(0),
    integrationTypes: smallint().array().$type<ApplicationIntegrationType[]>(),
    contexts: smallint().array().$type<InteractionContextType[]>(),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("application_commands_scope_unique")
      .on(table.applicationId, table.spaceId, table.type, table.name)
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.spaceId, table.applicationId],
      foreignColumns: [spaceMembersTable.spaceId, spaceMembersTable.userId],
      name: "application_commands_member_fkey",
    }).onDelete("cascade"),
  ],
);
