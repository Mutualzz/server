import {
  channelsTable,
  db,
  spaceMemberChannelFollowsTable,
  spaceMembersTable,
} from "@mutualzz/database";
import { memberFlags } from "@mutualzz/bitfield";
import {
  type APISpaceChannelFollows,
  ChannelType,
  HttpException,
  HttpStatusCode,
  isChannelFollowed,
} from "@mutualzz/types";
import type { PatchSpaceChannelFollows } from "@mutualzz/validators";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { deleteCache } from "@mutualzz/cache";
import { bigintArray } from "./bigintArray.ts";

const HIDE_UNFOLLOWED = memberFlags.HideUnfollowedChannels;

const hidesUnfollowed = (flags: bigint | string | number | null | undefined) =>
  (BigInt(flags ?? 0) & HIDE_UNFOLLOWED) === HIDE_UNFOLLOWED;

const groupFollows = (
  rows: { spaceId: bigint; channelId: bigint; followed: boolean }[],
) => {
  const bySpace = new Map<string, APISpaceChannelFollows["follows"]>();
  for (const row of rows) {
    const spaceId = row.spaceId.toString();
    const follows = bySpace.get(spaceId) ?? [];
    follows.push({
      channelId: row.channelId.toString(),
      followed: row.followed,
    });
    bySpace.set(spaceId, follows);
  }
  return bySpace;
};

export async function getSpaceChannelFollows(
  userId: string,
  spaceId: string,
): Promise<APISpaceChannelFollows> {
  const [member, rows] = await Promise.all([
    db.query.spaceMembersTable.findFirst({
      columns: { flags: true },
      where: and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, BigInt(userId)),
      ),
    }),
    db
      .select({
        spaceId: spaceMemberChannelFollowsTable.spaceId,
        channelId: spaceMemberChannelFollowsTable.channelId,
        followed: spaceMemberChannelFollowsTable.followed,
      })
      .from(spaceMemberChannelFollowsTable)
      .where(
        and(
          eq(spaceMemberChannelFollowsTable.spaceId, BigInt(spaceId)),
          eq(spaceMemberChannelFollowsTable.userId, BigInt(userId)),
        ),
      ),
  ]);

  return {
    spaceId,
    hideUnfollowed: hidesUnfollowed(member?.flags),
    follows: groupFollows(rows).get(spaceId) ?? [],
  };
}

export async function getChannelFollowsForUser(
  userId: string,
): Promise<APISpaceChannelFollows[]> {
  const [members, rows] = await Promise.all([
    db
      .select({ spaceId: spaceMembersTable.spaceId })
      .from(spaceMembersTable)
      .where(
        and(
          eq(spaceMembersTable.userId, BigInt(userId)),
          sql`(${spaceMembersTable.flags} & ${HIDE_UNFOLLOWED}) <> 0`,
        ),
      ),
    db
      .select({
        spaceId: spaceMemberChannelFollowsTable.spaceId,
        channelId: spaceMemberChannelFollowsTable.channelId,
        followed: spaceMemberChannelFollowsTable.followed,
      })
      .from(spaceMemberChannelFollowsTable)
      .where(eq(spaceMemberChannelFollowsTable.userId, BigInt(userId))),
  ]);

  const hiddenSpaces = new Set(members.map((row) => row.spaceId.toString()));
  const bySpace = groupFollows(rows);
  const spaceIds = new Set([...hiddenSpaces, ...bySpace.keys()]);

  return [...spaceIds].map((spaceId) => ({
    spaceId,
    hideUnfollowed: hiddenSpaces.has(spaceId),
    follows: bySpace.get(spaceId) ?? [],
  }));
}

export async function getChannelFollowTarget(channel: {
  id: string;
  type: ChannelType;
  parentId?: string | null;
}): Promise<{ channelId: string; parentId: string | null }> {
  const isThread =
    channel.type === ChannelType.PublicThread ||
    channel.type === ChannelType.PrivateThread;
  if (!isThread || !channel.parentId)
    return { channelId: channel.id, parentId: channel.parentId ?? null };

  const parent = await db.query.channelsTable.findFirst({
    columns: { parentId: true },
    where: eq(channelsTable.id, BigInt(channel.parentId)),
  });
  return {
    channelId: channel.parentId,
    parentId: parent?.parentId?.toString() ?? null,
  };
}

export async function getHiddenChannelUserIds(
  userIds: string[],
  spaceId: string,
  channelId: string,
  parentId: string | null | undefined,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (userIds.length === 0) return hidden;

  const hidingMembers = await db
    .select({ userId: spaceMembersTable.userId })
    .from(spaceMembersTable)
    .where(
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        sql`${spaceMembersTable.userId} = ANY(${bigintArray(userIds)})`,
        sql`(${spaceMembersTable.flags} & ${HIDE_UNFOLLOWED}) <> 0`,
      ),
    );
  if (hidingMembers.length === 0) return hidden;

  const hidingIds = hidingMembers.map((row) => row.userId.toString());
  const lookupIds = parentId ? [channelId, parentId] : [channelId];
  const rows = await db
    .select({
      userId: spaceMemberChannelFollowsTable.userId,
      channelId: spaceMemberChannelFollowsTable.channelId,
      followed: spaceMemberChannelFollowsTable.followed,
    })
    .from(spaceMemberChannelFollowsTable)
    .where(
      and(
        eq(spaceMemberChannelFollowsTable.spaceId, BigInt(spaceId)),
        sql`${spaceMemberChannelFollowsTable.userId} = ANY(${bigintArray(hidingIds)})`,
        sql`${spaceMemberChannelFollowsTable.channelId} = ANY(${bigintArray(lookupIds)})`,
      ),
    );

  const followsByUser = new Map<string, Map<string, boolean>>();
  for (const row of rows) {
    const userFollows =
      followsByUser.get(row.userId.toString()) ?? new Map<string, boolean>();
    userFollows.set(row.channelId.toString(), row.followed);
    followsByUser.set(row.userId.toString(), userFollows);
  }

  for (const userId of hidingIds) {
    const userFollows = followsByUser.get(userId) ?? new Map<string, boolean>();
    if (!isChannelFollowed(userFollows, channelId, parentId))
      hidden.add(userId);
  }
  return hidden;
}

const seedFollowsIfEmpty = async (userId: string, spaceId: string) => {
  const existing = await db
    .select({ channelId: spaceMemberChannelFollowsTable.channelId })
    .from(spaceMemberChannelFollowsTable)
    .where(
      and(
        eq(spaceMemberChannelFollowsTable.spaceId, BigInt(spaceId)),
        eq(spaceMemberChannelFollowsTable.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  if (existing.length > 0) return;

  const topLevel = await db
    .select({ id: channelsTable.id })
    .from(channelsTable)
    .where(
      and(
        eq(channelsTable.spaceId, BigInt(spaceId)),
        or(
          eq(channelsTable.type, ChannelType.Category),
          isNull(channelsTable.parentId),
        ),
        ne(channelsTable.type, ChannelType.PublicThread),
        ne(channelsTable.type, ChannelType.PrivateThread),
      ),
    );
  if (topLevel.length === 0) return;

  await db
    .insert(spaceMemberChannelFollowsTable)
    .values(
      topLevel.map((channel) => ({
        spaceId: BigInt(spaceId),
        userId: BigInt(userId),
        channelId: channel.id,
        followed: true,
      })),
    )
    .onConflictDoNothing();
};

export async function updateSpaceChannelFollows(
  userId: string,
  spaceId: string,
  patch: PatchSpaceChannelFollows,
): Promise<APISpaceChannelFollows> {
  if (patch.follows?.length) {
    const channelIds = [
      ...new Set(patch.follows.map((follow) => follow.channelId)),
    ];
    const channels = await db
      .select({ id: channelsTable.id, type: channelsTable.type })
      .from(channelsTable)
      .where(
        and(
          eq(channelsTable.spaceId, BigInt(spaceId)),
          inArray(channelsTable.id, channelIds.map(BigInt)),
        ),
      );
    const valid = new Set(
      channels
        .filter(
          (channel) =>
            channel.type !== ChannelType.PublicThread &&
            channel.type !== ChannelType.PrivateThread,
        )
        .map((channel) => channel.id.toString()),
    );
    if (channelIds.some((channelId) => !valid.has(channelId)))
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid channel");
  }

  if (patch.hideUnfollowed !== undefined) {
    if (patch.hideUnfollowed) await seedFollowsIfEmpty(userId, spaceId);
    await db
      .update(spaceMembersTable)
      .set({
        flags: patch.hideUnfollowed
          ? sql`${spaceMembersTable.flags} | ${HIDE_UNFOLLOWED}`
          : sql`${spaceMembersTable.flags} & ~${HIDE_UNFOLLOWED}::bigint`,
      })
      .where(
        and(
          eq(spaceMembersTable.spaceId, BigInt(spaceId)),
          eq(spaceMembersTable.userId, BigInt(userId)),
        ),
      );
    await deleteCache("spaceMember", `${spaceId}:${userId}`);
  }

  const removals = (patch.follows ?? []).filter(
    (follow) => follow.followed === null,
  );
  const upserts = (patch.follows ?? []).filter(
    (follow): follow is { channelId: string; followed: boolean } =>
      follow.followed !== null,
  );

  if (removals.length > 0)
    await db.delete(spaceMemberChannelFollowsTable).where(
      and(
        eq(spaceMemberChannelFollowsTable.spaceId, BigInt(spaceId)),
        eq(spaceMemberChannelFollowsTable.userId, BigInt(userId)),
        inArray(
          spaceMemberChannelFollowsTable.channelId,
          removals.map((follow) => BigInt(follow.channelId)),
        ),
      ),
    );

  if (upserts.length > 0)
    await db
      .insert(spaceMemberChannelFollowsTable)
      .values(
        upserts.map((follow) => ({
          spaceId: BigInt(spaceId),
          userId: BigInt(userId),
          channelId: BigInt(follow.channelId),
          followed: follow.followed,
        })),
      )
      .onConflictDoUpdate({
        target: [
          spaceMemberChannelFollowsTable.spaceId,
          spaceMemberChannelFollowsTable.userId,
          spaceMemberChannelFollowsTable.channelId,
        ],
        set: { followed: sql`excluded."followed"`, updatedAt: new Date() },
      });

  return getSpaceChannelFollows(userId, spaceId);
}
