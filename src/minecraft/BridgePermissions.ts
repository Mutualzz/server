import { type MinecraftPermission, permissionFlags } from "@mutualzz/bitfield";
import { db, minecraftLinksTable, spaceMembersTable } from "@mutualzz/database";
import { getMemberRoles, requireSpacePermissions } from "@mutualzz/util";
import { and, eq } from "drizzle-orm";

interface BridgeSpace {
  spaceId: bigint;
}

const bridgePermissionsOf = async (
  userId: string | bigint,
  bridge: BridgeSpace,
  needed: MinecraftPermission[],
) => {
  try {
    return await requireSpacePermissions({
      spaceId: bridge.spaceId.toString(),
      userId: userId.toString(),
      needed: ["ManageSpace", ...needed],
      mode: "Any",
    });
  } catch {
    return null;
  }
};

export const userHasBridgePermission = async (
  userId: string | bigint,
  bridge: BridgeSpace,
  ...needed: MinecraftPermission[]
) => Boolean(await bridgePermissionsOf(userId, bridge, needed));

const topRolePosition = async (spaceId: string, userId: string) => {
  const roles = await getMemberRoles(spaceId, userId);
  return Math.max(-1, ...roles.map((role) => role.position));
};

export const userOutranksPlayer = async (
  actorId: string,
  bridge: BridgeSpace,
  minecraftUuid: string,
  permission: MinecraftPermission,
) => {
  const link = await db.query.minecraftLinksTable.findFirst({
    where: eq(minecraftLinksTable.minecraftUuid, minecraftUuid),
    columns: { userId: true },
  });
  if (!link) return true;

  const targetId = link.userId.toString();
  if (targetId === actorId) return true;

  const actor = await bridgePermissionsOf(actorId, bridge, [permission]);
  if (!actor) return false;

  const ownerId = actor.space.ownerId.toString();
  if (actorId === ownerId) return true;
  if (targetId === ownerId) return false;
  if (
    (actor.permissions.bits & permissionFlags.Administrator) ===
    permissionFlags.Administrator
  )
    return true;

  const spaceId = bridge.spaceId.toString();
  const targetMember = await db.query.spaceMembersTable.findFirst({
    where: and(
      eq(spaceMembersTable.spaceId, bridge.spaceId),
      eq(spaceMembersTable.userId, link.userId),
    ),
    columns: { userId: true },
  });
  if (!targetMember) return true;

  const [actorTop, targetTop] = await Promise.all([
    topRolePosition(spaceId, actorId),
    topRolePosition(spaceId, targetId),
  ]);
  return actorTop > targetTop;
};
