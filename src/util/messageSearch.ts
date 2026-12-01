import { db, messageMentionsTable, messagesTable } from "@mutualzz/database";
import type { APIChannel } from "@mutualzz/types";
import {
  isMessageSearchQueryReady,
  parseMessageSearchQuery,
  type MessageSearchHasFilter,
} from "@mutualzz/validators";
import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import {
  and,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bigintArray } from "./bigintArray";
import { isSnowflakeIdentifier, resolveUserIdentifier } from "./Helpers";
import { Snowflake } from "./Snowflake";

dayjs.extend(customParseFormat);

function snowflakeToDate(snowflake: string): Date {
  return new Date(Number(BigInt(snowflake) >> 22n) + Snowflake.EPOCH);
}

function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function parseSearchDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (isSnowflakeIdentifier(trimmed)) return snowflakeToDate(trimmed);

  const formats = ["YYYY-MM-DD", "YYYY/MM/DD", "M/D/YYYY", "MM/DD/YYYY"];
  for (const format of formats) {
    const parsed = dayjs(trimmed, format, true);
    if (parsed.isValid()) {
      return parsed.endOf("day").toDate();
    }
  }

  const loose = dayjs(trimmed);
  return loose.isValid() ? loose.toDate() : null;
}

function parseSearchDateStart(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (isSnowflakeIdentifier(trimmed)) return snowflakeToDate(trimmed);

  const formats = ["YYYY-MM-DD", "YYYY/MM/DD", "M/D/YYYY", "MM/DD/YYYY"];
  for (const format of formats) {
    const parsed = dayjs(trimmed, format, true);
    if (parsed.isValid()) {
      return parsed.startOf("day").toDate();
    }
  }

  const loose = dayjs(trimmed);
  return loose.isValid() ? loose.toDate() : null;
}

const hasAttachments = sql`${messagesTable.attachments} <> '[]'::jsonb`;

function hasFilterCondition(filter: MessageSearchHasFilter): SQL {
  switch (filter) {
    case "link":
      return sql`(${messagesTable.codedLinks} <> '[]'::jsonb or ${messagesTable.content} ~* 'https?://')`;
    case "embed":
      return sql`${messagesTable.embeds} <> '[]'::jsonb`;
    case "file":
      return hasAttachments;
    case "image":
      return sql`(${hasAttachments} and exists (
        select 1 from jsonb_array_elements(${messagesTable.attachments}) elem
        where elem->>'contentType' like 'image/%'
      ))`;
    case "video":
      return sql`(${hasAttachments} and exists (
        select 1 from jsonb_array_elements(${messagesTable.attachments}) elem
        where elem->>'contentType' like 'video/%'
      ))`;
    case "sticker":
      return sql`${messagesTable.expressionIds} <> '{}'::bigint[]`;
  }
}

function mentionsUserCondition(userId: bigint): SQL {
  return exists(
    db
      .select({ messageId: messageMentionsTable.messageId })
      .from(messageMentionsTable)
      .where(
        and(
          eq(messageMentionsTable.targetId, userId),
          eq(messageMentionsTable.messageId, messagesTable.id),
          eq(messageMentionsTable.type, "user"),
        ),
      ),
  );
}

function resolveChannelByName(
  name: string,
  channels: APIChannel[],
): bigint | null {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return null;

  const exact = channels.find(
    (channel) => channel.name?.trim().toLowerCase() === normalized,
  );
  if (exact) return BigInt(exact.id);

  const partial = channels.find((channel) =>
    channel.name?.trim().toLowerCase().includes(normalized),
  );
  return partial ? BigInt(partial.id) : null;
}

async function resolveSearchUserId(
  value: string,
  currentUserId: string,
): Promise<bigint | null> {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "me") return BigInt(currentUserId);

  const user = await resolveUserIdentifier(value);
  return user ? BigInt(user.id) : null;
}

export async function buildMessageSearchWhere(
  rawQuery: string,
  options: {
    currentUserId: string;
    channelId?: bigint;
    channelIds?: bigint[];
    visibleChannels?: APIChannel[];
    allowChannelFilter?: boolean;
  },
): Promise<SQL[]> {
  if (!isMessageSearchQueryReady(rawQuery)) {
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Search query is too short",
    );
  }

  const parsed = parseMessageSearchQuery(rawQuery);
  const conditions: SQL[] = [];

  if (options.channelId) {
    conditions.push(eq(messagesTable.channelId, options.channelId));
  } else if (options.channelIds?.length) {
    conditions.push(inArray(messagesTable.channelId, options.channelIds));
  }

  if (parsed.text.trim()) {
    conditions.push(
      ilike(
        messagesTable.content,
        `%${escapeLikePattern(parsed.text.trim())}%`,
      ),
    );
  }

  if (parsed.from) {
    const authorId = await resolveSearchUserId(
      parsed.from,
      options.currentUserId,
    );
    if (!authorId) {
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Unknown user in from:",
      );
    }
    conditions.push(eq(messagesTable.authorId, authorId));
  }

  if (parsed.mentions) {
    const mentionUserId = await resolveSearchUserId(
      parsed.mentions,
      options.currentUserId,
    );
    if (!mentionUserId) {
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Unknown user in mentions:",
      );
    }
    conditions.push(mentionsUserCondition(mentionUserId));
  }

  if (parsed.in) {
    if (!options.allowChannelFilter || !options.visibleChannels?.length) {
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Channel filter is not available here",
      );
    }

    const channelId = resolveChannelByName(parsed.in, options.visibleChannels);
    if (!channelId) {
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Unknown channel in in:",
      );
    }
    conditions.push(eq(messagesTable.channelId, channelId));
  }

  if (parsed.pinned) {
    conditions.push(eq(messagesTable.pinned, true));
  }

  if (parsed.before) {
    const before = parseSearchDate(parsed.before);
    if (!before) {
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Invalid before: date",
      );
    }
    conditions.push(lte(messagesTable.createdAt, before));
  }

  if (parsed.after) {
    const after = parseSearchDateStart(parsed.after);
    if (!after) {
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid after: date");
    }
    conditions.push(gte(messagesTable.createdAt, after));
  }

  for (const filter of parsed.has) {
    conditions.push(hasFilterCondition(filter));
  }

  return conditions;
}

export function searchesByContentType(rawQuery: string): boolean {
  return parseMessageSearchQuery(rawQuery).has.length > 0;
}

export async function findNewestMatchesPerChannel(
  channelIds: bigint[],
  conditions: SQL[],
  limit: number,
): Promise<bigint[]> {
  const matches = await db.execute<{ id: bigint }>(sql`
    select newest.id
    from unnest(${bigintArray(channelIds.map(String))}) as searched("channelId")
    cross join lateral (
      select ${messagesTable.id} as id
      from ${messagesTable}
      where ${messagesTable.channelId} = searched."channelId"
      and ${and(...conditions)}
      order by ${messagesTable.id} desc
      limit ${limit}
    ) newest
    order by newest.id desc
    limit ${limit}
  `);

  return matches.rows.map(({ id }) => id);
}

export function combineMessageSearchWhere(conditions: SQL[]): SQL | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return and(...conditions);
}
