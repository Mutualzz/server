import { remote, remoteVoid } from "@mutualzz/util/Services.ts";
import { resolvePlayerName } from "./Bans";
import { disconnectBridgeSessions } from "./BridgeServers";
import {
  moderateOnServers,
  type ModerationAction,
  type ModerationTarget,
  moderationServerIds,
} from "./Moderation";
import { findOnlineBridgesForUuid, playersForBridge } from "./OnlinePlayers";
import { serverStatusesForBridge } from "./ServerStatuses";
import { connectedServerIds, isBridgeOnline } from "./SessionRegistry";
import { pushVoiceRooms } from "./VoiceRooms";

export const MinecraftRemote = {
  connectedServerIds: remote(
    "bridge",
    "minecraft.connectedServerIds",
    (bridgeId: string) => connectedServerIds(bridgeId),
    { fallback: () => [] },
  ),
  disconnectBridgeSessions: remoteVoid(
    "bridge",
    "minecraft.disconnectBridgeSessions",
    (
      bridgeId: string,
      closeCode: number,
      reason: string,
      serverId?: string,
    ) => {
      disconnectBridgeSessions(bridgeId, closeCode, reason, serverId);
    },
  ),
  findOnlineBridgesForUuid: remote(
    "bridge",
    "minecraft.findOnlineBridgesForUuid",
    (uuid: string) => findOnlineBridgesForUuid(uuid),
    { fallback: () => [] },
  ),
  isBridgeOnline: remote(
    "bridge",
    "minecraft.isBridgeOnline",
    (bridgeId: string) => isBridgeOnline(bridgeId),
    { fallback: () => false },
  ),
  moderateOnServers: remote(
    "bridge",
    "minecraft.moderateOnServers",
    (
      bridgeId: string,
      serverIds: string[] | "all",
      action: ModerationAction,
      target: ModerationTarget,
    ) => moderateOnServers(bridgeId, serverIds, action, target),
    { fallback: () => [] },
  ),
  moderationServerIds: remote(
    "bridge",
    "minecraft.moderationServerIds",
    (bridgeId: string) => moderationServerIds(bridgeId),
    { fallback: () => [] },
  ),
  playersForBridge: remote(
    "bridge",
    "minecraft.playersForBridge",
    (bridgeId: string) => playersForBridge(bridgeId),
    { fallback: () => [] },
  ),
  pushVoiceRooms: remoteVoid(
    "bridge",
    "minecraft.pushVoiceRooms",
    (bridgeId: string, serverId: string) => pushVoiceRooms(bridgeId, serverId),
  ),
  resolvePlayerName: remote(
    "bridge",
    "minecraft.resolvePlayerName",
    (bridgeId: string, minecraftUuid: string) =>
      resolvePlayerName(bridgeId, minecraftUuid),
  ),
  serverStatusesForBridge: remote(
    "bridge",
    "minecraft.serverStatusesForBridge",
    (bridgeId: string) => serverStatusesForBridge(bridgeId),
    { fallback: () => [] },
  ),
};
