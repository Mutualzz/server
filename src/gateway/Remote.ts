import { remote, remoteVoid } from "@mutualzz/util/Services.ts";
import { CallService } from "./call/Call.service";
import { PresenceService } from "./presence/Presence.service";
import { scheduleVoiceRecheck } from "./voice/VoiceRecheck";
import { VoiceStateService } from "./voice/VoiceState.service";

export const VoiceRemote = {
  applyMemberVoiceModeration: remoteVoid(
    "realtime",
    "voice.applyMemberVoiceModeration",
    (
      ...args: Parameters<typeof VoiceStateService.applyMemberVoiceModeration>
    ) => VoiceStateService.applyMemberVoiceModeration(...args),
  ),
  kickChannelFromVoice: remoteVoid(
    "realtime",
    "voice.kickChannelFromVoice",
    (...args: Parameters<typeof VoiceStateService.kickChannelFromVoice>) =>
      VoiceStateService.kickChannelFromVoice(...args),
  ),
  kickMemberFromVoice: remote(
    "realtime",
    "voice.kickMemberFromVoice",
    (...args: Parameters<typeof VoiceStateService.kickMemberFromVoice>) =>
      VoiceStateService.kickMemberFromVoice(...args),
    { fallback: () => false },
  ),
  moveMemberToVoiceChannel: remote(
    "realtime",
    "voice.moveMemberToVoiceChannel",
    (...args: Parameters<typeof VoiceStateService.moveMemberToVoiceChannel>) =>
      VoiceStateService.moveMemberToVoiceChannel(...args),
  ),
  scheduleVoiceRecheck: remoteVoid(
    "realtime",
    "voice.scheduleVoiceRecheck",
    (spaceId: string) => {
      scheduleVoiceRecheck(spaceId);
    },
  ),
};

export const CallRemote = {
  detachUserFromCall: remoteVoid(
    "realtime",
    "call.detachUserFromCall",
    (...args: Parameters<typeof CallService.detachUserFromCall>) =>
      CallService.detachUserFromCall(...args),
  ),
  endCallForChannel: remoteVoid(
    "realtime",
    "call.endCallForChannel",
    (...args: Parameters<typeof CallService.endCallForChannel>) =>
      CallService.endCallForChannel(...args),
  ),
  notifyUserOfActiveCall: remoteVoid(
    "realtime",
    "call.notifyUserOfActiveCall",
    (...args: Parameters<typeof CallService.notifyUserOfActiveCall>) =>
      CallService.notifyUserOfActiveCall(...args),
  ),
};

export const PresenceRemote = {
  clearAllMinecraftBridgeActivities: remoteVoid(
    "realtime",
    "presence.clearAllMinecraftBridgeActivities",
    (userId: string) =>
      PresenceService.clearAllMinecraftBridgeActivities(userId),
  ),
  setMinecraftBridgeActivity: remoteVoid(
    "realtime",
    "presence.setMinecraftBridgeActivity",
    (...args: Parameters<typeof PresenceService.setMinecraftBridgeActivity>) =>
      PresenceService.setMinecraftBridgeActivity(...args),
  ),
};
