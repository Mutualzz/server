import { usersTable } from "../users/User";
import type {
  APIAttachment,
  APICodedLink,
  APIComponentRow,
  APIMessageEmbed,
  APIMessageInteraction,
  APIMessageMention,
  AuthorizingIntegrationOwners,
} from "@mutualzz/types";
import { relations, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { channelsTable } from "../channel/Channel";
import { spacesTable } from "../spaces/Space";
import { messageReactionsTable } from "./MessageReaction";

export const messagesTable = pgTable(
  "messages",
  {
    id: bigint({ mode: "bigint" }).primaryKey(),
    type: smallint().notNull().default(0),

    authorId: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
    }),
    channelId: bigint({ mode: "bigint" })
      .notNull()
      .references(() => channelsTable.id, {
        onDelete: "cascade",
      }),

    spaceId: bigint({ mode: "bigint" }).references(() => spacesTable.id, {
      onDelete: "cascade",
    }),

    content: text(),

    edited: boolean().default(false).notNull(),

    pinned: boolean().default(false).notNull(),
    pinnedAt: timestamp({ withTimezone: true, mode: "date" }),
    pinnedBy: bigint({ mode: "bigint" }).references(() => usersTable.id, {
      onDelete: "set null",
    }),

    flags: bigint("flags", { mode: "bigint" })
      .notNull()
      .default(sql`0`),

    embeds: jsonb().$type<APIMessageEmbed[]>().notNull().default([]),
    codedLinks: jsonb().$type<APICodedLink[]>().notNull().default([]),
    attachments: jsonb().$type<APIAttachment[]>().notNull().default([]),
    expressionIds: bigint({ mode: "bigint" }).array().default([]).notNull(),

    repliedToId: bigint({ mode: "bigint" }).references(
      (): AnyPgColumn => messagesTable.id,
      {
        onDelete: "set null",
      },
    ),

    nonce: bigint({ mode: "bigint" }),

    createdAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),

    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),

    mentions: jsonb().$type<APIMessageMention[]>().notNull().default([]),
    interaction: jsonb().$type<APIMessageInteraction>(),
    authorizingIntegrationOwners: jsonb().$type<AuthorizingIntegrationOwners>(),
    components: jsonb().$type<APIComponentRow[]>().notNull().default([]),
  },
  (table) => [
    index("message_channel_id_id_idx").on(table.channelId, table.id),
    index("message_space_author_created_at_idx").on(
      table.spaceId,
      table.authorId,
      table.createdAt,
    ),
    index("message_channel_nonce_idx")
      .on(table.channelId, table.nonce)
      .where(sql`${table.nonce} is not null`),
    index("message_created_at_idx").on(table.createdAt),
    index("message_channel_pinned_idx")
      .on(table.channelId, table.pinnedAt)
      .where(sql`${table.pinned} = true`),
    index("message_replied_to_id_idx")
      .on(table.repliedToId)
      .where(sql`${table.repliedToId} is not null`),
    index("message_channel_attachments_idx")
      .on(table.channelId, table.id)
      .where(sql`${table.attachments} <> '[]'::jsonb`),
    index("message_channel_embeds_idx")
      .on(table.channelId, table.id)
      .where(sql`${table.embeds} <> '[]'::jsonb`),
    index("message_channel_links_idx")
      .on(table.channelId, table.id)
      .where(
        sql`${table.codedLinks} <> '[]'::jsonb or ${table.content} ~* 'https?://'`,
      ),
    index("message_channel_stickers_idx")
      .on(table.channelId, table.id)
      .where(sql`${table.expressionIds} <> '{}'::bigint[]`),
    index("message_content_trgm_idx").using(
      "gin",
      table.content.op("gin_trgm_ops"),
    ),
  ],
);

export const messageRelations = relations(messagesTable, ({ one, many }) => ({
  space: one(spacesTable, {
    fields: [messagesTable.spaceId],
    references: [spacesTable.id],
  }),
  channel: one(channelsTable, {
    fields: [messagesTable.channelId],
    references: [channelsTable.id],
  }),
  author: one(usersTable, {
    fields: [messagesTable.authorId],
    references: [usersTable.id],
  }),
  pinnedByUser: one(usersTable, {
    fields: [messagesTable.pinnedBy],
    references: [usersTable.id],
    relationName: "messagePinnedBy",
  }),
  repliedTo: one(messagesTable, {
    fields: [messagesTable.repliedToId],
    references: [messagesTable.id],
  }),
  reactions: many(messageReactionsTable),
}));
