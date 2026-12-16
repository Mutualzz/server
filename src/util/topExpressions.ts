import { and, eq, inArray } from "drizzle-orm";
import { db, expressionsTable } from "@mutualzz/database";
import { ExpressionType, type APITopEmoji } from "@mutualzz/types";
import { redis } from "./Redis";

const TOP_EXPRESSIONS_TTL_SECONDS = 60 * 60 * 24 * 30;
const TOP_EXPRESSIONS_LIMIT = 20;

const topEmojisKey = (spaceId: string) => `expressions:top:emojis:${spaceId}`;
const topStickersKey = (spaceId: string) =>
  `expressions:top:stickers:${spaceId}`;

const countMembers = async (key: string, members: string[]) => {
  if (members.length === 0) return;
  const pipeline = redis.pipeline();
  for (const member of members) pipeline.zincrby(key, 1, member);
  pipeline.expire(key, TOP_EXPRESSIONS_TTL_SECONDS);
  await pipeline.exec();
};

export const countSpaceEmojiUses = (spaceId: string, emojiKeys: string[]) =>
  countMembers(topEmojisKey(spaceId), emojiKeys);

export const countSpaceStickerUses = (spaceId: string, stickerIds: string[]) =>
  countMembers(topStickersKey(spaceId), [...new Set(stickerIds)]);

const existingExpressionIds = async (type: ExpressionType, ids: string[]) => {
  if (ids.length === 0) return new Set<string>();
  const rows = await db
    .select({ id: expressionsTable.id })
    .from(expressionsTable)
    .where(
      and(
        eq(expressionsTable.type, type),
        inArray(
          expressionsTable.id,
          ids.map((id) => BigInt(id)),
        ),
      ),
    );
  return new Set(rows.map((row) => String(row.id)));
};

export const getTopSpaceEmojis = async (
  spaceId: string,
): Promise<APITopEmoji[]> => {
  const rankedKeys = await redis.zrevrange(
    topEmojisKey(spaceId),
    0,
    TOP_EXPRESSIONS_LIMIT - 1,
  );

  const customIds = rankedKeys
    .filter((key) => key.startsWith("e:"))
    .map((key) => key.slice(2));
  const existing = await existingExpressionIds(ExpressionType.Emoji, customIds);

  return rankedKeys.flatMap((key): APITopEmoji[] => {
    if (key.startsWith("e:")) {
      const id = key.slice(2);
      return existing.has(id) ? [{ type: "expression", id }] : [];
    }
    const value = key.slice(2);
    return value ? [{ type: "unicode", value }] : [];
  });
};

export const getTopSpaceStickers = async (spaceId: string) => {
  const rankedIds = await redis.zrevrange(
    topStickersKey(spaceId),
    0,
    TOP_EXPRESSIONS_LIMIT - 1,
  );
  const existing = await existingExpressionIds(
    ExpressionType.Sticker,
    rankedIds,
  );
  return rankedIds.filter((stickerId) => existing.has(stickerId));
};

export { emojiKeysInContent } from "./emojiKeys";
