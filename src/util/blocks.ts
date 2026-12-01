import { db, relationshipsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode, RelationshipType } from "@mutualzz/types";
import { and, eq, or } from "drizzle-orm";

export async function getBlockedUserIds(userId: string): Promise<Set<string>> {
  const rows = await db
    .select({
      userId: relationshipsTable.userId,
      otherUserId: relationshipsTable.otherUserId,
    })
    .from(relationshipsTable)
    .where(
      and(
        eq(relationshipsTable.type, RelationshipType.Blocked),
        or(
          eq(relationshipsTable.userId, BigInt(userId)),
          eq(relationshipsTable.otherUserId, BigInt(userId)),
        ),
      ),
    );

  const blockedIds = new Set<string>();

  for (const row of rows) {
    blockedIds.add(
      row.userId.toString() === userId
        ? row.otherUserId.toString()
        : row.userId.toString(),
    );
  }

  return blockedIds;
}

export async function getIdsBlockedByUser(
  userId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ otherUserId: relationshipsTable.otherUserId })
    .from(relationshipsTable)
    .where(
      and(
        eq(relationshipsTable.type, RelationshipType.Blocked),
        eq(relationshipsTable.userId, BigInt(userId)),
      ),
    );

  return new Set(rows.map((row) => row.otherUserId.toString()));
}

export async function filterOutBlockersOf(
  authorId: string,
  userIds: string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];

  const rows = await db
    .select({ userId: relationshipsTable.userId })
    .from(relationshipsTable)
    .where(
      and(
        eq(relationshipsTable.type, RelationshipType.Blocked),
        eq(relationshipsTable.otherUserId, BigInt(authorId)),
      ),
    );
  const blockerIds = new Set(rows.map((row) => row.userId.toString()));

  return userIds.filter((userId) => !blockerIds.has(userId));
}

export async function isBlockedBetween(
  userA: string,
  userB: string,
): Promise<boolean> {
  if (userA === userB) return false;

  const row = await db.query.relationshipsTable.findFirst({
    where: and(
      eq(relationshipsTable.type, RelationshipType.Blocked),
      or(
        and(
          eq(relationshipsTable.userId, BigInt(userA)),
          eq(relationshipsTable.otherUserId, BigInt(userB)),
        ),
        and(
          eq(relationshipsTable.userId, BigInt(userB)),
          eq(relationshipsTable.otherUserId, BigInt(userA)),
        ),
      ),
    ),
    columns: { id: true },
  });

  return !!row;
}

export async function assertNotBlocked(
  actorId: string,
  targetId: string,
  message = "User not found",
): Promise<void> {
  if (await isBlockedBetween(actorId, targetId)) {
    throw new HttpException(HttpStatusCode.NotFound, message);
  }
}

export async function assertUserVisible(
  viewerId: string,
  targetUserId: string,
): Promise<void> {
  if (String(viewerId) === String(targetUserId)) return;

  if (await isBlockedBetween(viewerId, targetUserId)) {
    throw new HttpException(HttpStatusCode.NotFound, "User not found");
  }
}

interface AuthoredItem {
  authorId: string | bigint | number | null;
}

const isByBlockedAuthor = (item: AuthoredItem, blockedIds: Set<string>) =>
  item.authorId !== null && blockedIds.has(item.authorId.toString());

export function hasBlockedAuthor(
  items: AuthoredItem[],
  blockedIds: Set<string>,
): boolean {
  if (blockedIds.size === 0) return false;

  return items.some((item) => isByBlockedAuthor(item, blockedIds));
}

export function filterByBlockedAuthors<T extends AuthoredItem>(
  items: T[],
  blockedIds: Set<string>,
): T[] {
  if (blockedIds.size === 0) return items;

  return items.filter((item) => !isByBlockedAuthor(item, blockedIds));
}

export function hideBlockedReplies<
  T extends { repliedTo?: AuthoredItem | null },
>(messages: T[], blockedIds: Set<string>): T[] {
  if (blockedIds.size === 0) return messages;

  return messages.map((message) =>
    message.repliedTo && isByBlockedAuthor(message.repliedTo, blockedIds)
      ? { ...message, repliedTo: null }
      : message,
  );
}
