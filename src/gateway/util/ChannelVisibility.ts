import {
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
) {
  try {
    const [space, channel] = await Promise.all([
      getSpace(spaceId),
      getChannel(channelId),
    ]);
    if (!space || !channel || String(channel.spaceId) !== spaceId) return false;
    if (String(space.ownerId) === userId) return true;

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
    if (base.has("Administrator")) return true;

    const bits = resolveEffectiveChannelBits({
      baseBits: base.bits,
      userId,
      everyoneRoleId: spaceId,
      memberRoleIds: memberRoles.map((role) => String(role.id)),
      parentOverwrites,
      channelOverwrites,
    });

    return hasAll(bits, permissionFlags.ViewChannel);
  } catch (error) {
    logger.error(
      `Failed to resolve visibility of channel ${channelId} for ${userId}:`,
      error,
    );
    return false;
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

export function clearChannelVisibility(socket: WebSocket) {
  for (const entry of visibilityBySocket.get(socket)?.values() ?? [])
    entry.expiresAt = 0;
}
