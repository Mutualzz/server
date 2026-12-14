import {
  hasAll,
  permissionFlags,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import {
  channelRecipientsTable,
  db,
  rolesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
} from "@mutualzz/database";
import { ChannelType } from "@mutualzz/types";
import { and, eq, sql } from "drizzle-orm";
import { bigintArray } from "../bigintArray.ts";
import { filterOutBlockersOf } from "../blocks.ts";
import {
  getChannel,
  getChannelOverwrites,
  getEveryoneRole,
  getSpace,
} from "../Helpers.ts";
import { resolveSpacePermissions } from "../permissions/space.ts";
import { isSpaceInLockdown } from "../spaceLockdown.ts";
import { filterNsfwViewers, isNsfwChannel } from "../nsfw.ts";

interface RecipientChannel {
  id: string;
  type: ChannelType;
}

const filterDmRecipients = async (channelId: string, userIds: string[]) => {
  const rows = await db
    .select({ userId: channelRecipientsTable.userId })
    .from(channelRecipientsTable)
    .where(eq(channelRecipientsTable.channelId, BigInt(channelId)));
  const recipientIds = new Set(rows.map((row) => row.userId.toString()));

  return userIds.filter((userId) => recipientIds.has(userId));
};

const filterSpaceRecipients = async (channelId: string, userIds: string[]) => {
  const channel = await getChannel(channelId);
  if (!channel?.spaceId) return [];

  const space = await getSpace(channel.spaceId);
  if (!space || isSpaceInLockdown(space)) return [];

  const viewerIds = isNsfwChannel(channel, space)
    ? await filterNsfwViewers(userIds)
    : userIds;

  const spaceId = BigInt(space.id);
  const ids = bigintArray(viewerIds);

  const [
    memberRows,
    roleRows,
    everyoneRole,
    channelOverwrites,
    parentOverwrites,
  ] = await Promise.all([
    db
      .select({ userId: spaceMembersTable.userId })
      .from(spaceMembersTable)
      .where(
        and(
          eq(spaceMembersTable.spaceId, spaceId),
          sql`${spaceMembersTable.userId} = ANY(${ids})`,
        ),
      ),
    db
      .select({
        userId: spaceMemberRolesTable.userId,
        id: rolesTable.id,
        allow: rolesTable.allow,
        deny: rolesTable.deny,
      })
      .from(spaceMemberRolesTable)
      .innerJoin(rolesTable, eq(spaceMemberRolesTable.roleId, rolesTable.id))
      .where(
        and(
          eq(spaceMemberRolesTable.spaceId, spaceId),
          sql`${spaceMemberRolesTable.userId} = ANY(${ids})`,
        ),
      ),
    getEveryoneRole(space.id),
    getChannelOverwrites(space.id, channel.id),
    channel.parentId ? getChannelOverwrites(space.id, channel.parentId) : null,
  ]);

  const memberIds = new Set(memberRows.map((row) => row.userId.toString()));
  const rolesByUser = new Map<string, typeof roleRows>();
  for (const row of roleRows) {
    const userId = row.userId.toString();
    const roles = rolesByUser.get(userId) ?? [];
    roles.push(row);
    rolesByUser.set(userId, roles);
  }

  return viewerIds.filter((userId) => {
    if (userId === String(space.ownerId)) return true;
    if (!memberIds.has(userId)) return false;

    const roles = rolesByUser.get(userId) ?? [];
    const base = resolveSpacePermissions({
      spaceOwnerId: String(space.ownerId),
      userId,
      everyoneAllow: BigInt(everyoneRole?.allow ?? 0n),
      everyoneDeny: BigInt(everyoneRole?.deny ?? 0n),
      roleAllows: roles.map((role) => BigInt(role.allow)),
      roleDenies: roles.map((role) => BigInt(role.deny ?? 0n)),
    });
    if (base.has("Administrator")) return true;

    const bits = resolveEffectiveChannelBits({
      baseBits: base.bits,
      userId,
      everyoneRoleId: String(space.id),
      memberRoleIds: roles.map((role) => role.id.toString()),
      parentOverwrites,
      channelOverwrites,
    });
    return hasAll(bits, permissionFlags.ViewChannel);
  });
};

export const filterMessageRecipients = async (
  channel: RecipientChannel,
  authorId: string,
  userIds: string[],
): Promise<string[]> => {
  const unblockedIds = await filterOutBlockersOf(authorId, userIds);
  if (unblockedIds.length === 0) return [];

  if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM)
    return filterDmRecipients(channel.id, unblockedIds);

  return filterSpaceRecipients(channel.id, unblockedIds);
};
