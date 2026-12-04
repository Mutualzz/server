import { remote, remoteVoid } from "@mutualzz/util/Services.ts";
import { CallService } from "./call/Call.service";
import { PresenceService } from "./presence/Presence.service";
import { scheduleVoiceRecheck } from "./voice/VoiceRecheck";
import { VoiceStateService } from "./voice/VoiceState.service";

export const VoiceRemote = {
  applyMemberVoiceModeration: remoteVoid(
    "gateway",
    "voice.applyMemberVoiceModeration",
    (
      ...args: Parameters<typeof VoiceStateService.applyMemberVoiceModeration>
    ) => VoiceStateService.applyMemberVoiceModeration(...args),
  ),
  kickChannelFromVoice: remoteVoid(
    "gateway",
    "voice.kickChannelFromVoice",
    (...args: Parameters<typeof VoiceStateService.kickChannelFromVoice>) =>
      VoiceStateService.kickChannelFromVoice(...args),
  ),
  kickMemberFromVoice: remote(
    "gateway",
    "voice.kickMemberFromVoice",
    (...args: Parameters<typeof VoiceStateService.kickMemberFromVoice>) =>
      VoiceStateService.kickMemberFromVoice(...args),
    { fallback: () => false },
  ),
  moveMemberToVoiceChannel: remote(
    "gateway",
    "voice.moveMemberToVoiceChannel",
    (...args: Parameters<typeof VoiceStateService.moveMemberToVoiceChannel>) =>
      VoiceStateService.moveMemberToVoiceChannel(...args),
  ),
  scheduleVoiceRecheck: remoteVoid(
    "gateway",
    "voice.scheduleVoiceRecheck",
    (spaceId: string) => {
      scheduleVoiceRecheck(spaceId);
    },
  ),
};

export const CallRemote = {
  detachUserFromCall: remoteVoid(
    "gateway",
    "call.detachUserFromCall",
    (...args: Parameters<typeof CallService.detachUserFromCall>) =>
      CallService.detachUserFromCall(...args),
  ),
  endCallForChannel: remoteVoid(
    "gateway",
    "call.endCallForChannel",
    (...args: Parameters<typeof CallService.endCallForChannel>) =>
      CallService.endCallForChannel(...args),
  ),
  notifyUserOfActiveCall: remoteVoid(
    "gateway",
    "call.notifyUserOfActiveCall",
    (...args: Parameters<typeof CallService.notifyUserOfActiveCall>) =>
      CallService.notifyUserOfActiveCall(...args),
  ),
};

export const PresenceRemote = {
  clearAllMinecraftBridgeActivities: remoteVoid(
    "gateway",
    "presence.clearAllMinecraftBridgeActivities",
    (userId: string) =>
      PresenceService.clearAllMinecraftBridgeActivities(userId),
  ),
  setMinecraftBridgeActivity: remoteVoid(
    "gateway",
    "presence.setMinecraftBridgeActivity",
    (...args: Parameters<typeof PresenceService.setMinecraftBridgeActivity>) =>
      PresenceService.setMinecraftBridgeActivity(...args),
  ),
};
