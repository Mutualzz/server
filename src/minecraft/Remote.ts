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
    "realtime",
    "minecraft.connectedServerIds",
    (bridgeId: string) => connectedServerIds(bridgeId),
    { fallback: () => [] },
  ),
  disconnectBridgeSessions: remoteVoid(
    "realtime",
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
    "realtime",
    "minecraft.findOnlineBridgesForUuid",
    (uuid: string) => findOnlineBridgesForUuid(uuid),
    { fallback: () => [] },
  ),
  isBridgeOnline: remote(
    "realtime",
    "minecraft.isBridgeOnline",
    (bridgeId: string) => isBridgeOnline(bridgeId),
    { fallback: () => false },
  ),
  moderateOnServers: remote(
    "realtime",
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
    "realtime",
    "minecraft.moderationServerIds",
    (bridgeId: string) => moderationServerIds(bridgeId),
    { fallback: () => [] },
  ),
  playersForBridge: remote(
    "realtime",
    "minecraft.playersForBridge",
    (bridgeId: string) => playersForBridge(bridgeId),
    { fallback: () => [] },
  ),
  pushVoiceRooms: remoteVoid(
    "realtime",
    "minecraft.pushVoiceRooms",
    (bridgeId: string, serverId: string) => pushVoiceRooms(bridgeId, serverId),
  ),
  resolvePlayerName: remote(
    "realtime",
    "minecraft.resolvePlayerName",
    (bridgeId: string, minecraftUuid: string) =>
      resolvePlayerName(bridgeId, minecraftUuid),
  ),
  serverStatusesForBridge: remote(
    "realtime",
    "minecraft.serverStatusesForBridge",
    (bridgeId: string) => serverStatusesForBridge(bridgeId),
    { fallback: () => [] },
  ),
};
