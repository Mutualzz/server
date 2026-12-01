import { remote, remoteVoid } from "@mutualzz/util/Services.ts";
import { DiscordBridgePeer } from "./DiscordBridgePeer";

export const DiscordRemote = {
  canAccessChannel: remote(
    "bot",
    "discord.canAccessChannel",
    (guildId: string, channelId: string) =>
      DiscordBridgePeer.canAccessChannel(guildId, channelId),
    { fallback: () => false },
  ),
  canUserManageChannel: remote(
    "bot",
    "discord.canUserManageChannel",
    (discordUserId: string, guildId: string, channelId: string) =>
      DiscordBridgePeer.canUserManageChannel(discordUserId, guildId, channelId),
    { fallback: () => false },
  ),
  getInviteUrl: remote(
    "bot",
    "discord.getInviteUrl",
    () => DiscordBridgePeer.getInviteUrl(),
    { fallback: () => DiscordBridgePeer.getInviteUrl() },
  ),
  reloadBindings: remoteVoid("bot", "discord.reloadBindings", () =>
    DiscordBridgePeer.reloadBindings(),
  ),
  resolveBindingNames: remote(
    "bot",
    "discord.resolveBindingNames",
    (guildId: string, channelId: string) =>
      DiscordBridgePeer.resolveBindingNames(guildId, channelId),
    { fallback: () => ({}) },
  ),
};
