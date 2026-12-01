import {
  bridgeMembersTable,
  bridgesTable,
  db,
  minecraftLinksTable,
  spaceBansTable,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  emitEvent,
  fireAndForget,
  requireSpacePermissions,
} from "@mutualzz/util";
import { and, eq } from "drizzle-orm";
import { AppBridgePeer } from "./AppBridgePeer";
import { isBannedFromBridge } from "./Bans";

export type BridgeRole = "admin" | "member";

export const userCanManageBridge = async (
  userId: string | bigint,
  bridge: { spaceId: bigint },
) => {
  try {
    await requireSpacePermissions({
      spaceId: bridge.spaceId.toString(),
      userId: typeof userId === "bigint" ? userId.toString() : userId,
      needed: ["ManageSpace"],
    });
    return true;
  } catch {
    return false;
  }
};

export const userIsSpaceMember = async (
  userId: string | bigint,
  spaceId: bigint,
) => {
  const uid = typeof userId === "bigint" ? userId : BigInt(userId);
  const row = await db.query.spaceMembersTable.findFirst({
    where: and(
      eq(spaceMembersTable.spaceId, spaceId),
      eq(spaceMembersTable.userId, uid),
    ),
  });
  return Boolean(row);
};

export const bridgeRoleForUser = async (
  userId: string | bigint,
  bridge: { spaceId: bigint },
  isBridgeMember: boolean,
): Promise<BridgeRole | null> => {
  if (await userCanManageBridge(userId, bridge)) return "admin";
  if (isBridgeMember) return "member";
  if (await userIsSpaceMember(userId, bridge.spaceId)) return "member";
  return null;
};

export const userCanAccessBridge = async (
  userId: string | bigint,
  bridge: { spaceId: bigint },
  isBridgeMember: boolean,
) => Boolean(await bridgeRoleForUser(userId, bridge, isBridgeMember));

export const userCanAccessBridgeById = async (
  userId: string | bigint,
  bridgeId: string,
) => {
  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, BigInt(bridgeId)),
  });
  if (!bridge) return false;
  return userCanAccessBridge(
    userId,
    bridge,
    await isBridgeMember(bridge.id, userId),
  );
};

export const handleSpaceMemberRemoved = async (
  spaceId: string,
  userId: string,
  banned: boolean,
) => {
  const bridge = await db.query.bridgesTable.findFirst({
    columns: { id: true },
    where: eq(bridgesTable.spaceId, BigInt(spaceId)),
  });
  if (!bridge) return;

  if (banned) await removeMember(bridge.id, userId);
  else if (await isBridgeMember(bridge.id, userId))
    await AppBridgePeer.addOutsider(bridge.id.toString(), userId);
};

export const handleSpaceMemberAdded = async (
  spaceId: string,
  userId: string,
) => {
  const bridge = await db.query.bridgesTable.findFirst({
    columns: { id: true },
    where: eq(bridgesTable.spaceId, BigInt(spaceId)),
  });
  if (bridge) await AppBridgePeer.removeOutsider(bridge.id.toString(), userId);
};

export const ensureMember = async (
  bridgeId: string | bigint,
  userId: string | bigint,
): Promise<boolean> => {
  const bid = typeof bridgeId === "bigint" ? bridgeId : BigInt(bridgeId);
  const uid = typeof userId === "bigint" ? userId : BigInt(userId);

  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, bid),
  });
  if (!bridge) return false;

  if (await userIsSpaceMember(uid, bridge.spaceId)) return false;

  const spaceBan = await db.query.spaceBansTable.findFirst({
    columns: { userId: true },
    where: and(
      eq(spaceBansTable.spaceId, bridge.spaceId),
      eq(spaceBansTable.userId, uid),
    ),
  });
  if (spaceBan) return false;

  const link = await db.query.minecraftLinksTable.findFirst({
    where: eq(minecraftLinksTable.userId, uid),
    columns: { minecraftUuid: true },
  });
  if (link && (await isBannedFromBridge(bid, link.minecraftUuid))) return false;

  const existing = await db.query.bridgeMembersTable.findFirst({
    where: and(
      eq(bridgeMembersTable.bridgeId, bid),
      eq(bridgeMembersTable.userId, uid),
    ),
  });
  if (existing) return false;

  await db.insert(bridgeMembersTable).values({
    bridgeId: bid,
    userId: uid,
  });

  void AppBridgePeer.addOutsider(bid.toString(), uid.toString());
  AppBridgePeer.emitBridgeServersUpdate(bid.toString(), { members: true });

  fireAndForget(() =>
    emitEvent({
      event: "BridgeMemberAdd",
      user_id: uid.toString(),
      data: {
        bridgeId: bid.toString(),
        spaceId: bridge.spaceId.toString(),
        name: bridge.name,
        role: "member" as const,
      },
    }),
  );

  return true;
};

export const removeMember = async (
  bridgeId: string | bigint,
  userId: string | bigint,
): Promise<boolean> => {
  const bid = typeof bridgeId === "bigint" ? bridgeId : BigInt(bridgeId);
  const uid = typeof userId === "bigint" ? userId : BigInt(userId);

  const deleted = await db
    .delete(bridgeMembersTable)
    .where(
      and(
        eq(bridgeMembersTable.bridgeId, bid),
        eq(bridgeMembersTable.userId, uid),
      ),
    )
    .returning({ userId: bridgeMembersTable.userId });

  if (deleted.length === 0) return false;

  void AppBridgePeer.removeOutsider(bid.toString(), uid.toString());
  AppBridgePeer.emitBridgeServersUpdate(bid.toString(), { members: true });

  fireAndForget(() =>
    emitEvent({
      event: "BridgeMemberRemove",
      user_id: uid.toString(),
      data: { bridgeId: bid.toString() },
    }),
  );

  return true;
};

export const removeAllMembershipsForUser = async (
  userId: string | bigint,
): Promise<void> => {
  const uid = typeof userId === "bigint" ? userId : BigInt(userId);
  const rows = await db
    .delete(bridgeMembersTable)
    .where(eq(bridgeMembersTable.userId, uid))
    .returning({ bridgeId: bridgeMembersTable.bridgeId });

  for (const row of rows) {
    void AppBridgePeer.removeOutsider(row.bridgeId.toString(), uid.toString());
    fireAndForget(() =>
      emitEvent({
        event: "BridgeMemberRemove",
        user_id: uid.toString(),
        data: { bridgeId: row.bridgeId.toString() },
      }),
    );
  }
};

export const listMemberUserIds = async (
  bridgeId: string | bigint,
): Promise<string[]> => {
  const bid = typeof bridgeId === "bigint" ? bridgeId : BigInt(bridgeId);
  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, bid),
  });
  if (!bridge) return [];

  const [spaceMembers, bridgeMembers] = await Promise.all([
    db.query.spaceMembersTable.findMany({
      where: eq(spaceMembersTable.spaceId, bridge.spaceId),
    }),
    db.query.bridgeMembersTable.findMany({
      where: eq(bridgeMembersTable.bridgeId, bid),
    }),
  ]);

  const ids = new Set<string>();
  for (const m of spaceMembers) ids.add(m.userId.toString());
  for (const m of bridgeMembers) ids.add(m.userId.toString());
  return [...ids];
};

export const isBridgeMember = async (
  bridgeId: string | bigint,
  userId: string | bigint,
): Promise<boolean> => {
  const bid = typeof bridgeId === "bigint" ? bridgeId : BigInt(bridgeId);
  const uid = typeof userId === "bigint" ? userId : BigInt(userId);
  const row = await db.query.bridgeMembersTable.findFirst({
    where: and(
      eq(bridgeMembersTable.bridgeId, bid),
      eq(bridgeMembersTable.userId, uid),
    ),
  });
  return Boolean(row);
};
