import { applicationBotFlags, BitField } from "@mutualzz/bitfield";
import { type EVENT, GatewayOpcodes } from "@mutualzz/types";
import { hideMessageContent } from "@mutualzz/util/messageContent";
import type { WebSocket } from "./WebSocket";

const BOT_OPCODES = new Set<number>([
  GatewayOpcodes.Identify,
  GatewayOpcodes.Resume,
  GatewayOpcodes.Heartbeat,
  GatewayOpcodes.PresenceUpdate,
  GatewayOpcodes.TypingStart,
  GatewayOpcodes.RequestSpaceMembers,
]);

const BOT_EVENTS = new Set<EVENT>([
  "ApplicationBotUpdate",
  "InteractionCreate",
  "SpaceCreate",
  "SpaceUpdate",
  "SpaceDelete",
  "SpaceMemberAdd",
  "SpaceMemberUpdate",
  "SpaceMemberRemove",
  "SpaceMemberRoleAdd",
  "SpaceMemberRoleAddBulk",
  "SpaceMemberRoleRemove",
  "ChannelCreate",
  "ChannelUpdate",
  "ChannelUpdateBulk",
  "ChannelDelete",
  "ChannelDeleteBulk",
  "ThreadCreate",
  "ThreadUpdate",
  "ThreadDelete",
  "ThreadMembersUpdate",
  "ForumUpdate",
  "MessageCreate",
  "MessageUpdate",
  "MessageDelete",
  "MessageDeleteBulk",
  "MessageReactionAdd",
  "MessageReactionRemove",
  "MessageReactionRemoveAll",
  "MessageReactionRemoveEmoji",
  "RoleCreate",
  "RoleUpdate",
  "RoleDelete",
]);

export const canUseOpcode = (socket: WebSocket, opcode: number) =>
  !socket.bot || BOT_OPCODES.has(opcode);

export const canGetEvent = (socket: WebSocket, event: EVENT) =>
  !socket.bot || BOT_EVENTS.has(event);

export const hideContentFromBot = (socket: WebSocket, data: unknown) => {
  if (!socket.bot || !socket.userId) return data;

  const flags = BitField.fromBits(applicationBotFlags, socket.bot.flags);
  return flags.has("MessageContent")
    ? data
    : hideMessageContent(data, socket.userId);
};
