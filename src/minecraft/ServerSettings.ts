import { bridgeMinecraftServersTable, db } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { and, eq } from "drizzle-orm";
import { AppBridgePeer } from "./AppBridgePeer";
import { syncBansForServer } from "./Bans.ts";
import { deliverPendingEdits } from "./InventoryEdits.ts";
import { playersForBridge } from "./OnlinePlayers";
import { sendToSocket, sessionsForBridge } from "./SessionRegistry";

const logger = new Logger({ tag: "MinecraftSettings" });

export type ServerSettings = {
  inventorySync: boolean;
  remoteModeration: boolean;
  remoteInventoryEdit: boolean;
  banCommand: string;
  unbanCommand: string;
};

export type ServerSettingsPatch = Partial<ServerSettings>;

export const serverSettingsOf = (
  row: Pick<
    typeof bridgeMinecraftServersTable.$inferSelect,
    keyof ServerSettings
  >,
): ServerSettings => ({
  inventorySync: row.inventorySync,
  remoteModeration: row.remoteModeration,
  remoteInventoryEdit: row.remoteInventoryEdit,
  banCommand: row.banCommand,
  unbanCommand: row.unbanCommand,
});

const pushServerSettings = (
  bridgeId: string,
  serverId: string,
  settings: ServerSettings,
) => {
  for (const session of sessionsForBridge(bridgeId)) {
    if (session.serverId !== serverId) continue;
    session.remoteModeration = settings.remoteModeration;
    session.remoteInventoryEdit = settings.remoteInventoryEdit;
    sendToSocket(session.socket, { op: "settings", d: settings });
  }
};

export const updateServerSettings = async (
  bridgeId: bigint,
  serverId: string,
  patch: ServerSettingsPatch,
) => {
  const existing = await db.query.bridgeMinecraftServersTable.findFirst({
    where: and(
      eq(bridgeMinecraftServersTable.bridgeId, bridgeId),
      eq(bridgeMinecraftServersTable.serverId, serverId),
    ),
  });
  if (!existing) return null;

  const previous = serverSettingsOf(existing);
  const next: ServerSettings = { ...previous, ...patch };

  await db
    .update(bridgeMinecraftServersTable)
    .set(next)
    .where(eq(bridgeMinecraftServersTable.id, existing.id));

  const bridgeKey = bridgeId.toString();
  pushServerSettings(bridgeKey, serverId, next);
  AppBridgePeer.emitBridgeServersUpdate(bridgeKey);

  if (next.remoteModeration && !previous.remoteModeration) {
    void syncBansForServer(bridgeKey, serverId).catch((error) =>
      logger.error(`Ban sync failed for ${bridgeKey}/${serverId}: ${error}`),
    );
  }

  if (next.remoteInventoryEdit && !previous.remoteInventoryEdit) {
    const playersOnServer = playersForBridge(bridgeKey).filter(
      (player) => player.serverId === serverId,
    );
    for (const player of playersOnServer) {
      void deliverPendingEdits(bridgeKey, serverId, player.uuid).catch(
        (error) =>
          logger.error(`Edit delivery failed for ${player.uuid}: ${error}`),
      );
    }
  }

  return next;
};
