import {
  bridgeDiscordBindingsTable,
  bridgeMinecraftServersTable,
  bridgeTokensTable,
  bridgeVoiceBindingsTable,
  db,
} from "@mutualzz/database";
import { and, eq, isNull } from "drizzle-orm";
import { AppBridgePeer } from "./AppBridgePeer";
import { sessionsForBridge } from "./SessionRegistry";
import { setupTokenName } from "./setupCodes";

export const SERVER_REMOVED_CLOSE_CODE = 4010;
export const TOKEN_REVOKED_CLOSE_CODE = 4011;
export const BRIDGE_DISABLED_CLOSE_CODE = 4003;

export const disconnectBridgeSessions = (
  bridgeId: string,
  closeCode: number,
  reason: string,
  serverId?: string,
) => {
  for (const session of sessionsForBridge(bridgeId)) {
    if (serverId !== undefined && session.serverId !== serverId) continue;
    session.socket.close(closeCode, reason);
  }
};

export const removeBridgeServer = async (
  bridgeId: bigint,
  serverId: string,
) => {
  await db.transaction(async (transaction) => {
    await transaction
      .update(bridgeTokensTable)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(bridgeTokensTable.bridgeId, bridgeId),
          eq(bridgeTokensTable.name, setupTokenName(serverId)),
          isNull(bridgeTokensTable.revokedAt),
        ),
      );
    await transaction
      .delete(bridgeDiscordBindingsTable)
      .where(
        and(
          eq(bridgeDiscordBindingsTable.bridgeId, bridgeId),
          eq(bridgeDiscordBindingsTable.serverId, serverId),
        ),
      );
    await transaction
      .delete(bridgeVoiceBindingsTable)
      .where(
        and(
          eq(bridgeVoiceBindingsTable.bridgeId, bridgeId),
          eq(bridgeVoiceBindingsTable.serverId, serverId),
        ),
      );
    await transaction
      .delete(bridgeMinecraftServersTable)
      .where(
        and(
          eq(bridgeMinecraftServersTable.bridgeId, bridgeId),
          eq(bridgeMinecraftServersTable.serverId, serverId),
        ),
      );
  });

  const bridgeKey = bridgeId.toString();
  disconnectBridgeSessions(
    bridgeKey,
    SERVER_REMOVED_CLOSE_CODE,
    "This server was removed from the bridge",
    serverId,
  );

  AppBridgePeer.emitBridgeServersUpdate(bridgeKey);
};
