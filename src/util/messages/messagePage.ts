import { db, messagesTable } from "@mutualzz/database";
import type { APIMessage } from "@mutualzz/types";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import { normalizeJSON } from "../JSON.ts";
import { publicUserColumns } from "../Helpers.ts";

interface MessagePageQuery {
  around?: string;
  before?: string;
  after?: string;
  limit: number;
}

export const findMessagePage = async (
  channelId: string | bigint,
  { around, before, after, limit }: MessagePageQuery,
  blockedIds: Set<string> = new Set(),
): Promise<APIMessage[]> => {
  const excludeBlocked =
    blockedIds.size > 0
      ? or(
          isNull(messagesTable.authorId),
          notInArray(messagesTable.authorId, [...blockedIds].map(BigInt)),
        )
      : undefined;

  const findMessages = async (
    range: SQL | undefined,
    orderBy: SQL,
    rowLimit: number,
  ) =>
    normalizeJSON(
      await db.query.messagesTable.findMany({
        with: {
          author: { columns: publicUserColumns },
          repliedTo: true,
        },
        where: and(
          eq(messagesTable.channelId, BigInt(channelId)),
          range,
          excludeBlocked,
        ),
        orderBy,
        limit: rowLimit,
      }),
    ) as unknown as APIMessage[];

  const oldestFirst = asc(messagesTable.id);
  const newestFirst = desc(messagesTable.id);

  if (around) {
    const olderLimit = Math.floor(limit / 2);
    const [older, newer] = await Promise.all([
      findMessages(
        lt(messagesTable.id, BigInt(around)),
        newestFirst,
        olderLimit,
      ),
      findMessages(
        gte(messagesTable.id, BigInt(around)),
        oldestFirst,
        limit - olderLimit,
      ),
    ]);

    return [...older.reverse(), ...newer];
  }

  if (before)
    return findMessages(
      lt(messagesTable.id, BigInt(before)),
      newestFirst,
      limit,
    );

  if (after)
    return findMessages(
      gte(messagesTable.id, BigInt(after)),
      oldestFirst,
      limit,
    );

  return findMessages(undefined, newestFirst, limit);
};
