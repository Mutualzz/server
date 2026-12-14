import {
  ALL_BITS,
  hasAll,
  permissionFlags,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import {
  getChannel,
  getChannelOverwrites,
  getEveryoneRole,
  getMemberRoles,
  getSpace,
} from "@mutualzz/util";
import { resolveSpacePermissions } from "@mutualzz/util/permissions/space";
import { logger } from "../Logger";
import type { WebSocket } from "./WebSocket";
import { canSeeNsfw, isNsfwChannel } from "@mutualzz/util/nsfw";
import { isThreadMember } from "@mutualzz/util/threads";
import { ChannelType, isThreadChannelType } from "@mutualzz/types";

const VISIBILITY_TTL_MS = 1_000;

interface VisibilityEntry {
  expiresAt: number;
  visible: Promise<boolean>;
}

const visibilityBySocket = new WeakMap<
  WebSocket,
  Map<string, VisibilityEntry>
>();

async function canUserViewChannel(
  userId: string,
  spaceId: string,
  channelId: string,
): Promise<boolean> {
  const channel = await getChannel(channelId);
  if (!channel || String(channel.spaceId) !== spaceId) return false;
  if (!isThreadChannelType(channel.type))
    return hasAll(
      (await resolveUserChannelBits(userId, spaceId, channelId)) ?? 0n,
      permissionFlags.ViewChannel,
    );

  if (!channel.parentId) return false;
  const parentBits = await resolveUserChannelBits(
    userId,
    spaceId,
    String(channel.parentId),
  );
  if (!parentBits || !hasAll(parentBits, permissionFlags.ViewChannel))
    return false;
  if (channel.type !== ChannelType.PrivateThread) return true;
  if (hasAll(parentBits, permissionFlags.ManageThreads)) return true;
  return isThreadMember(channelId, userId);
}

async function resolveUserChannelBits(
  userId: string,
  spaceId: string,
  channelId: string,
): Promise<bigint | null> {
  try {
    const [space, channel] = await Promise.all([
      getSpace(spaceId),
      getChannel(channelId),
    ]);
    if (!space || !channel || String(channel.spaceId) !== spaceId) return null;
    if (String(space.ownerId) === userId) return ALL_BITS;

    const [everyoneRole, memberRoles, channelOverwrites, parentOverwrites] =
      await Promise.all([
        getEveryoneRole(spaceId),
        getMemberRoles(spaceId, userId),
        getChannelOverwrites(spaceId, channelId),
        channel.parentId
          ? getChannelOverwrites(spaceId, String(channel.parentId))
          : null,
      ]);

    const base = resolveSpacePermissions({
      spaceOwnerId: String(space.ownerId),
      userId,
      everyoneAllow: BigInt(everyoneRole?.allow ?? 0n),
      everyoneDeny: BigInt(everyoneRole?.deny ?? 0n),
      roleAllows: memberRoles.map((role) => BigInt(role.allow)),
      roleDenies: memberRoles.map((role) => BigInt(role.deny ?? 0n)),
    });
    if (base.has("Administrator")) return ALL_BITS;

    const bits = resolveEffectiveChannelBits({
      baseBits: base.bits,
      userId,
      everyoneRoleId: spaceId,
      memberRoleIds: memberRoles.map((role) => String(role.id)),
      parentOverwrites,
      channelOverwrites,
    });

    return bits;
  } catch (error) {
    logger.error(
      `Failed to resolve visibility of channel ${channelId} for ${userId}:`,
      error,
    );
    return null;
  }
}

export function canSocketViewChannel(
  socket: WebSocket,
  spaceId: string,
  channelId: string,
): Promise<boolean> {
  const { userId } = socket;
  if (!userId) return Promise.resolve(false);

  let entries = visibilityBySocket.get(socket);
  if (!entries) {
    entries = new Map();
    visibilityBySocket.set(socket, entries);
  }

  const now = Date.now();
  const previous = entries.get(channelId);
  if (previous && previous.expiresAt > now) return previous.visible;

  const pending = previous?.visible ?? Promise.resolve(false);
  const visible = pending.then(() =>
    canUserViewChannel(userId, spaceId, channelId),
  );
  entries.set(channelId, { expiresAt: now + VISIBILITY_TTL_MS, visible });
  return visible;
}

export async function canSocketReadChannel(
  socket: WebSocket,
  spaceId: string,
  channelId: string,
) {
  if (!(await canSocketViewChannel(socket, spaceId, channelId))) return false;

  const [space, eventChannel] = await Promise.all([
    getSpace(spaceId),
    getChannel(channelId),
  ]);
  const channel =
    eventChannel &&
    isThreadChannelType(eventChannel.type) &&
    eventChannel.parentId
      ? await getChannel(String(eventChannel.parentId))
      : eventChannel;
  if (!channel || !isNsfwChannel(channel, space)) return true;
  return socket.userId ? canSeeNsfw(socket.userId) : false;
}

export function clearChannelVisibility(socket: WebSocket) {
  for (const entry of visibilityBySocket.get(socket)?.values() ?? [])
    entry.expiresAt = 0;
}
