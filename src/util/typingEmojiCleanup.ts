import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  db,
  spaceMemberProfilesTable,
  spaceMembersTable,
  toPublicUser,
  userProfilesTable,
  usersTable,
} from "@mutualzz/database";
import type { APIPrivateUser } from "@mutualzz/types";
import { and, eq, ne, sql, type SQL, type AnyColumn } from "drizzle-orm";
import { execNormalizedMany } from "./dbHelpers";
import { fireAndForget } from "./fireAndForget";
import { getMember } from "./Helpers";
import { emitEvent } from "./RabbitMQ";
import { emitUserUpdate } from "./UserEvents";

export type TypingEmojiCleanupTarget =
  | { expressionId: string }
  | { spaceId: string; userId?: string };

const containsSlot = (column: AnyColumn, target: TypingEmojiCleanupTarget) => {
  const slot =
    "expressionId" in target
      ? { type: "expression", id: target.expressionId }
      : { type: "expression", spaceId: target.spaceId };
  return sql`${column} @> ${JSON.stringify([slot])}::jsonb`;
};

const memberFilters = (
  typingEmojisColumn: AnyColumn,
  spaceIdColumn: AnyColumn,
  userIdColumn: AnyColumn,
  target: TypingEmojiCleanupTarget,
) => {
  const filters: SQL[] = [containsSlot(typingEmojisColumn, target)];
  if ("spaceId" in target) {
    filters.push(ne(spaceIdColumn, BigInt(target.spaceId)));
    if (target.userId) filters.push(eq(userIdColumn, BigInt(target.userId)));
  }
  return and(...filters);
};

const userFilters = (
  typingEmojisColumn: AnyColumn,
  userIdColumn: AnyColumn,
  target: TypingEmojiCleanupTarget,
) => {
  const filters: SQL[] = [containsSlot(typingEmojisColumn, target)];
  if ("spaceId" in target && target.userId)
    filters.push(eq(userIdColumn, BigInt(target.userId)));
  return and(...filters);
};

export async function clearTypingEmojis(target: TypingEmojiCleanupTarget) {
  const [updatedUsers, , updatedMembers] = await Promise.all([
    execNormalizedMany<APIPrivateUser>(
      db
        .update(usersTable)
        .set({ typingEmojis: null })
        .where(userFilters(usersTable.typingEmojis, usersTable.id, target))
        .returning(),
    ),
    db
      .update(userProfilesTable)
      .set({ typingEmojis: null })
      .where(
        userFilters(
          userProfilesTable.typingEmojis,
          userProfilesTable.userId,
          target,
        ),
      ),
    db
      .update(spaceMembersTable)
      .set({ typingEmojis: null })
      .where(
        memberFilters(
          spaceMembersTable.typingEmojis,
          spaceMembersTable.spaceId,
          spaceMembersTable.userId,
          target,
        ),
      )
      .returning({
        spaceId: spaceMembersTable.spaceId,
        userId: spaceMembersTable.userId,
      }),
    db
      .update(spaceMemberProfilesTable)
      .set({ typingEmojis: null })
      .where(
        memberFilters(
          spaceMemberProfilesTable.typingEmojis,
          spaceMemberProfilesTable.spaceId,
          spaceMemberProfilesTable.userId,
          target,
        ),
      ),
  ]);

  for (const updatedUser of updatedUsers) {
    await setCache("user", updatedUser.id, toPublicUser({ ...updatedUser }));
    await setCache("authUser", updatedUser.id, updatedUser);
    await emitUserUpdate(updatedUser);
  }

  const touchedSpaceIds = new Set<string>();
  for (const { spaceId, userId } of updatedMembers) {
    const spaceIdText = String(spaceId);
    const userIdText = String(userId);
    await deleteCache("spaceMember", `${spaceIdText}:${userIdText}`);
    touchedSpaceIds.add(spaceIdText);
  }

  for (const spaceId of touchedSpaceIds) {
    await invalidateCache("spaceMembers", spaceId);
    await invalidateCache("spaceHydrated", spaceId);
  }

  for (const { spaceId, userId } of updatedMembers) {
    const member = await getMember(String(spaceId), String(userId));
    if (!member) continue;
    await emitEvent({
      event: "SpaceMemberUpdate",
      space_id: String(spaceId),
      data: member,
    });
  }
}

export function clearTypingEmojisLater(target: TypingEmojiCleanupTarget) {
  fireAndForget(() => clearTypingEmojis(target), {
    label: "typingEmojis:cleanup",
    meta: target,
  });
}
