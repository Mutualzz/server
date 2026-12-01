import {
  bridgeMinecraftServersTable,
  bridgesTable,
  bridgeTokensTable,
  db,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { Snowflake } from "@mutualzz/util";
import { minecraftIdentifyData } from "@mutualzz/validators";
import { and, eq, isNull } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { AppBridgePeer } from "../AppBridgePeer";
import { syncBansForServer } from "../Bans.ts";
import { serverSettingsOf } from "../ServerSettings.ts";
import { setupTokenName } from "../setupCodes";
import { listVoiceRoomNames } from "../VoiceRooms.ts";
import { registerSession, sendToSocket } from "../SessionRegistry";
import { hashBridgeToken } from "../tokens";
import type { MinecraftPayload } from "../types";
import { closeWithError } from "./shared";

const logger = new Logger({ tag: "MinecraftWS" });

export const handleIdentify = async (
  socket: WebSocket,
  payload: MinecraftPayload,
) => {
  const parsed = minecraftIdentifyData.safeParse(payload.d);
  if (!parsed.success) {
    closeWithError(
      socket,
      "missing_credentials",
      "token and serverId are required",
    );
    return;
  }

  const { token, serverId } = parsed.data;

  const tokenHash = hashBridgeToken(token);
  const tokenRow = await db.query.bridgeTokensTable.findFirst({
    where: and(
      eq(bridgeTokensTable.tokenHash, tokenHash),
      isNull(bridgeTokensTable.revokedAt),
    ),
  });

  if (!tokenRow) {
    closeWithError(socket, "invalid_token", "Invalid or revoked token", 4003);
    return;
  }

  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, tokenRow.bridgeId),
  });

  if (!bridge || bridge.status !== 0) {
    closeWithError(socket, "bridge_disabled", "Bridge is disabled", 4003);
    return;
  }

  const existingServer = await db.query.bridgeMinecraftServersTable.findFirst({
    where: and(
      eq(bridgeMinecraftServersTable.bridgeId, bridge.id),
      eq(bridgeMinecraftServersTable.serverId, serverId),
    ),
  });

  const serverRow = existingServer
    ? (
        await db
          .update(bridgeMinecraftServersTable)
          .set({ lastSeenAt: new Date() })
          .where(eq(bridgeMinecraftServersTable.id, existingServer.id))
          .returning()
      )[0]
    : (
        await db
          .insert(bridgeMinecraftServersTable)
          .values({
            id: BigInt(Snowflake.generate()),
            bridgeId: bridge.id,
            serverId,
            displayName: serverId,
            lastSeenAt: new Date(),
          })
          .returning()
      )[0];
  const settings = serverSettingsOf(serverRow);

  await db
    .update(bridgeTokensTable)
    .set({ lastUsedAt: new Date() })
    .where(eq(bridgeTokensTable.id, tokenRow.id));

  if (socket.readyState !== socket.OPEN) return;

  const sessionId = randomUUID();
  const bridgeId = bridge.id.toString();

  registerSession({
    socket,
    sessionId,
    bridgeId,
    spaceId: bridge.spaceId.toString(),
    serverId,
    tokenId: tokenRow.id.toString(),
    lastHeartbeatAt: Date.now(),
    readyAt: Date.now(),
    remoteModeration: settings.remoteModeration,
    remoteInventoryEdit: settings.remoteInventoryEdit,
  });

  const voiceRooms = await listVoiceRoomNames(bridgeId, serverId);

  sendToSocket(socket, {
    op: "ready",
    d: {
      bridgeId,
      bridgeName: bridge.name,
      serverId,
      sessionId,
      voiceRooms,
      settings,
    },
  });

  const firstSetupConnect =
    tokenRow.name === setupTokenName(serverId) && tokenRow.lastUsedAt === null;
  AppBridgePeer.emitBridgeServersUpdate(
    bridgeId,
    firstSetupConnect ? { pairedServerId: serverId } : {},
  );

  if (settings.remoteModeration) {
    void syncBansForServer(bridgeId, serverId).catch((err) =>
      logger.error(`Ban sync failed for ${bridgeId}/${serverId}: ${err}`),
    );
  }

  logger.info(
    `Minecraft bridge connected bridge=${bridgeId} server=${serverId}`,
  );
};
