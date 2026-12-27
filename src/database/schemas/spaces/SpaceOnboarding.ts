import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { usersTable } from "../users/User";
import { spacesTable } from "./Space";

export const spaceOnboardingTable = pgTable("space_onboarding", {
  spaceId: bigint({ mode: "bigint" })
    .primaryKey()
    .references(() => spacesTable.id, { onDelete: "cascade" }),
  enabled: boolean().notNull().default(false),
  mode: smallint().notNull().default(0),
  defaultChannelIds: bigint({ mode: "bigint" }).array().notNull().default([]),
  updatedAt: timestamp({ mode: "date", withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const spaceOnboardingPromptsTable = pgTable(
  "space_onboarding_prompts",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    type: smallint().notNull().default(0),
    title: varchar({ length: 100 }).notNull(),
    singleSelect: boolean().notNull().default(false),
    required: boolean().notNull().default(false),
    inOnboarding: boolean().notNull().default(true),
  },
  (table) => [index("space_onboarding_prompts_space_id_idx").on(table.spaceId)],
);

export const spaceOnboardingOptionsTable = pgTable(
  "space_onboarding_options",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    promptId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spaceOnboardingPromptsTable.id, {
        onDelete: "cascade",
      }),
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    title: varchar({ length: 50 }).notNull(),
    description: varchar({ length: 100 }),
    emojiUnicode: text(),
    emojiId: bigint({ mode: "bigint" }),
    roleIds: bigint({ mode: "bigint" }).array().notNull().default([]),
    channelIds: bigint({ mode: "bigint" }).array().notNull().default([]),
  },
  (table) => [
    index("space_onboarding_options_prompt_id_idx").on(table.promptId),
    index("space_onboarding_options_space_id_idx").on(table.spaceId),
  ],
);

export const spaceMemberOnboardingResponsesTable = pgTable(
  "space_member_onboarding_responses",
  {
    spaceId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spacesTable.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    optionId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => spaceOnboardingOptionsTable.id, {
        onDelete: "cascade",
      }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId, table.optionId] }),
    index("space_member_onboarding_responses_user_id_idx").on(table.userId),
    index("space_member_onboarding_responses_option_id_idx").on(table.optionId),
  ],
);
