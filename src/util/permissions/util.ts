import {
  type APIChannel,
  type APISpace,
  type APISpaceMember,
  ChannelType,
} from "@mutualzz/types";
import {
  permissionFlags,
  resolveBaseBits,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";

export type RequireMode = "All" | "Any";

export function getMemberRoleIdsIdsOnly(member: APISpaceMember): string[] {
  return (member.roles ?? []).map((mr) => mr.roleId).filter(Boolean);
}

export function computeBaseBitsFromSpace(
  space: APISpace,
  member: APISpaceMember,
): {
  baseBits: bigint;
  memberRoleIds: string[];
} {
  return computeBaseBitsFromRoleIds(space, getMemberRoleIdsIdsOnly(member));
}

export function computeBaseBitsFromRoleIds(
  space: APISpace,
  memberRoleIds: string[],
): {
  baseBits: bigint;
  memberRoleIds: string[];
} {
  const roles = (space.roles ?? []).map((r) => ({
    id: r.id.toString(),
    allow: r.allow,
    deny: r.deny,
  }));

  // resolveBaseBits in engine.ts now handles allow/deny internally
  const baseBits = resolveBaseBits(space.id.toString(), roles, memberRoleIds);

  return { baseBits, memberRoleIds };
}

export function findHiddenChannelIds(
  space: APISpace,
  userId: bigint,
  userRoleIds: string[],
): Set<string> {
  const hidden = new Set<string>();
  if (BigInt(space.ownerId) === userId) return hidden;

  const channels = space.channels ?? [];
  const { baseBits, memberRoleIds } = computeBaseBitsFromRoleIds(
    space,
    userRoleIds,
  );
  if (
    (baseBits & permissionFlags.Administrator) ===
    permissionFlags.Administrator
  )
    return hidden;

  const visible = new Set(
    filterVisibleChannelsForUser(space, userId, userRoleIds).map((channel) =>
      String(channel.id),
    ),
  );

  for (const channel of channels) {
    const channelId = String(channel.id);
    if (visible.has(channelId)) continue;

    if (channel.type === ChannelType.Category) {
      const bits = resolveEffectiveChannelBits({
        baseBits,
        userId: userId.toString(),
        everyoneRoleId: space.id.toString(),
        memberRoleIds,
        parentOverwrites: null,
        channelOverwrites: channel.overwrites ?? null,
      });
      if (
        (bits & permissionFlags.ViewChannel) ===
        permissionFlags.ViewChannel
      )
        continue;
    }

    hidden.add(channelId);
  }

  return hidden;
}

export function filterVisibleChannelsForUser(
  space: APISpace,
  userId: bigint,
  userRoleIds: string[],
  requiredBits: bigint = permissionFlags.ViewChannel,
): APIChannel[] {
  if (BigInt(space.ownerId) === userId) return space.channels ?? [];

  const channels = space.channels ?? [];
  if (channels.length === 0) return [];

  const byId = new Map<string, APIChannel>();
  for (const channel of channels) byId.set(channel.id.toString(), channel);

  const { baseBits, memberRoleIds } = computeBaseBitsFromRoleIds(
    space,
    userRoleIds,
  );

  if (
    (baseBits & permissionFlags.Administrator) ===
    permissionFlags.Administrator
  ) {
    return channels;
  }

  const canView = (channel: APIChannel): boolean => {
    const parent = channel.parentId
      ? byId.get(channel.parentId.toString())
      : null;

    const effectiveBits = resolveEffectiveChannelBits({
      baseBits,
      userId: userId.toString(),
      everyoneRoleId: space.id.toString(), // @everyone == space.id
      memberRoleIds,
      parentOverwrites: parent?.overwrites ?? null,
      channelOverwrites: channel.overwrites ?? null,
    });

    return (effectiveBits & requiredBits) === requiredBits;
  };

  const visibleNonCategories = channels.filter(
    (channel) => channel.type !== ChannelType.Category && canView(channel),
  );

  const visibleParentIds = new Set(
    visibleNonCategories
      .map((c) => c.parentId)
      .filter((id): id is string => Boolean(id))
      .map(String),
  );

  const visibleCategories = channels.filter(
    (c) =>
      c.type === ChannelType.Category && visibleParentIds.has(String(c.id)),
  );

  const sortPos = (a: APIChannel, b: APIChannel) =>
    (a.position ?? 0) - (b.position ?? 0);

  visibleCategories.sort(sortPos);
  visibleNonCategories.sort(sortPos);

  return [...visibleCategories, ...visibleNonCategories];
}
