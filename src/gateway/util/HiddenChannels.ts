import { invalidateCache } from "@mutualzz/cache";
import { channelsTable, db } from "@mutualzz/database";
import { type APIChannel, type APISpace, ChannelType } from "@mutualzz/types";
import {
  type EventOpts,
  findHiddenChannelIds,
  getChannel,
  getMemberRoles,
  getSpaceHydrated,
} from "@mutualzz/util";
import { inArray } from "drizzle-orm";
import { logger } from "../Logger";
import {
  canSocketReadChannel,
  canSocketViewChannel,
} from "./ChannelVisibility";
import { hideContentFromBot } from "./Bots";
import { readHiddenChannels, saveHiddenChannels } from "./HiddenChannelStore";
import { Send } from "./Send";
import { SessionRuntime } from "./SessionRuntime";
import type { WebSocket } from "./WebSocket";

const SYNC_DELAY_MS = 500;
const FRESH_SPACE_MS = 250;

const pendingSyncs = new WeakMap<WebSocket, Map<string, NodeJS.Timeout>>();
const freshSpaces = new Map<string, Promise<APISpace | null>>();

const loadFreshSpace = (spaceId: string) => {
  const existing = freshSpaces.get(spaceId);
  if (existing) return existing;

  const loading = invalidateCache("spaceHydrated", spaceId).then(() =>
    getSpaceHydrated(spaceId),
  );
  freshSpaces.set(spaceId, loading);
  setTimeout(() => freshSpaces.delete(spaceId), FRESH_SPACE_MS).unref();
  return loading;
};

const hiddenMap = (socket: WebSocket) => (socket.hiddenChannels ??= new Map());

const isHidden = (socket: WebSocket, channel: APIChannel) =>
  !!socket.hiddenChannels
    ?.get(String(channel.spaceId))
    ?.has(String(channel.id));

const setHidden = (
  socket: WebSocket,
  spaceId: string,
  channelIds: Set<string>,
) => {
  hiddenMap(socket).set(spaceId, channelIds);
  saveHiddenChannels(socket);
};

export function filterSpaceChannels(
  socket: WebSocket,
  space: APISpace,
  roleIds: string[],
): APISpace {
  const { userId } = socket;
  if (!userId || !space.channels) return space;

  const hidden = findHiddenChannelIds(space, BigInt(userId), roleIds);
  setHidden(socket, String(space.id), hidden);

  return {
    ...space,
    channels: space.channels
      .filter((channel) => !hidden.has(String(channel.id)))
      .map((channel) => ({ ...channel, parent: undefined })),
  };
}

async function isChannelVisible(socket: WebSocket, channel: APIChannel) {
  const spaceId = String(channel.spaceId);
  const channelId = String(channel.id);
  if (await canSocketViewChannel(socket, spaceId, channelId)) return true;
  if (channel.type !== ChannelType.Category) return false;

  const space = await getSpaceHydrated(spaceId);
  for (const child of space?.channels ?? []) {
    if (String(child.parentId ?? "") !== channelId) continue;
    if (await canSocketViewChannel(socket, spaceId, String(child.id)))
      return true;
  }
  return false;
}

async function restrictCreate(socket: WebSocket, channel: APIChannel) {
  if (!channel.spaceId) return channel;
  if (await isChannelVisible(socket, channel)) return channel;

  const spaceId = String(channel.spaceId);
  const hidden = new Set(socket.hiddenChannels?.get(spaceId));
  hidden.add(String(channel.id));
  setHidden(socket, spaceId, hidden);
  return null;
}

async function restrictUpdate(socket: WebSocket, channel: APIChannel) {
  if (!channel.spaceId) return channel;
  if (isHidden(socket, channel)) return null;
  return (await isChannelVisible(socket, channel)) ? channel : null;
}

function restrictDelete(socket: WebSocket, channel: APIChannel) {
  if (!channel.spaceId || !isHidden(socket, channel)) return channel;

  const spaceId = String(channel.spaceId);
  const hidden = new Set(socket.hiddenChannels?.get(spaceId));
  hidden.delete(String(channel.id));
  setHidden(socket, spaceId, hidden);
  return null;
}

export async function restrictChannelEvent(
  socket: WebSocket,
  event: EventOpts["event"],
  data: any,
) {
  switch (event) {
    case "SpaceCreate": {
      const member = (data?.members ?? []).find(
        (candidate: any) => String(candidate?.userId) === socket.userId,
      );
      return filterSpaceChannels(
        socket,
        data,
        (member?.roles ?? []).map((role: any) => String(role.roleId)),
      );
    }
    case "SpaceDelete":
      if (socket.hiddenChannels?.delete(String(data?.id)))
        saveHiddenChannels(socket);
      return data;
    case "ChannelCreate":
      return restrictCreate(socket, data);
    case "ChannelUpdate":
      return data?.lastMessage ? data : restrictUpdate(socket, data);
    case "ChannelUpdateBulk": {
      const channels: APIChannel[] = [];
      for (const channel of data ?? []) {
        const allowed = await restrictUpdate(socket, channel);
        if (allowed) channels.push(allowed);
      }
      return channels.length > 0 ? channels : null;
    }
    case "ChannelDelete":
      return restrictDelete(socket, data);
    case "ThreadCreate":
    case "ThreadUpdate":
      return data?.spaceId &&
        (await canSocketViewChannel(
          socket,
          String(data.spaceId),
          String(data.id),
        ))
        ? data
        : null;
    case "ThreadMembersUpdate": {
      const userId = socket.userId ?? "";
      if (
        (data?.removedUserIds ?? []).map(String).includes(userId) ||
        (data?.addedUserIds ?? []).map(String).includes(userId)
      )
        return data;
      return data?.spaceId &&
        (await canSocketViewChannel(
          socket,
          String(data.spaceId),
          String(data.threadId),
        ))
        ? data
        : null;
    }
    case "ChannelDeleteBulk": {
      const channels = (data ?? []).filter((channel: APIChannel) =>
        restrictDelete(socket, channel),
      );
      return channels.length > 0 ? channels : null;
    }
    case "SpaceEventCreate":
    case "SpaceEventUpdate":
    case "SpaceEventUserAdd":
    case "SpaceEventUserRemove":
      return !data?.channelId ||
        (data?.spaceId &&
          (await canSocketReadChannel(
            socket,
            String(data.spaceId),
            String(data.channelId),
          )))
        ? data
        : null;
    default:
      return data;
  }
}

const sendDispatch = (
  socket: WebSocket,
  type: "ChannelCreate" | "ChannelDeleteBulk",
  data: unknown,
) =>
  Send(socket, {
    op: "Dispatch",
    t: type,
    d: hideContentFromBot(socket, data),
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
  });

async function sendRevealed(socket: WebSocket, channelIds: string[]) {
  if (channelIds.length === 0) return;

  const rows = await db
    .select({
      id: channelsTable.id,
      lastMessageId: channelsTable.lastMessageId,
    })
    .from(channelsTable)
    .where(inArray(channelsTable.id, channelIds.map(BigInt)));

  const channels: APIChannel[] = [];
  for (const row of rows) {
    const channel = await getChannel(row.id.toString());
    if (channel)
      channels.push({
        ...channel,
        lastMessageId: row.lastMessageId?.toString() ?? null,
      });
  }

  channels.sort(
    (first, second) =>
      Number(second.type === ChannelType.Category) -
      Number(first.type === ChannelType.Category),
  );

  for (const channel of channels)
    await sendDispatch(socket, "ChannelCreate", channel);
}

async function syncSpace(socket: WebSocket, spaceId: string) {
  const { userId } = socket;
  if (!userId || !SessionRuntime.has(socket.sessionId)) return;
  if (!socket.spaceChannels?.has(spaceId)) return;

  const space = await loadFreshSpace(spaceId);
  if (!space) return;

  const roles = await getMemberRoles(spaceId, userId);
  const current = findHiddenChannelIds(
    space,
    BigInt(userId),
    roles.map((role) => String(role.id)),
  );
  const previous = socket.hiddenChannels?.get(spaceId) ?? new Set<string>();

  const existing = new Set(
    (space.channels ?? []).map((channel) => String(channel.id)),
  );
  const revealed = [...previous].filter(
    (channelId) => existing.has(channelId) && !current.has(channelId),
  );
  const removed = [...current].filter((channelId) => !previous.has(channelId));
  if (revealed.length === 0 && removed.length === 0) return;

  setHidden(socket, spaceId, current);

  if (removed.length > 0)
    await sendDispatch(
      socket,
      "ChannelDeleteBulk",
      removed.map((channelId) => ({ id: channelId, spaceId })),
    );
  await sendRevealed(socket, revealed);
}

function scheduleSync(socket: WebSocket, spaceId: string) {
  const pending = pendingSyncs.get(socket) ?? new Map();
  pendingSyncs.set(socket, pending);
  clearTimeout(pending.get(spaceId));

  const timer = setTimeout(() => {
    pending.delete(spaceId);
    syncSpace(socket, spaceId).catch((error: unknown) => {
      logger.error(
        `Failed to sync channels of ${spaceId} for ${socket.userId}:`,
        error,
      );
    });
  }, SYNC_DELAY_MS);
  timer.unref();
  pending.set(spaceId, timer);
}

export async function restoreHiddenChannels(socket: WebSocket) {
  socket.hiddenChannels =
    (await readHiddenChannels(socket.sessionId)) ?? new Map();
}

export function syncAllSpaces(socket: WebSocket) {
  for (const spaceId of socket.spaceChannels?.keys() ?? [])
    scheduleSync(socket, spaceId);
}

export function syncChannelsAfter(
  socket: WebSocket,
  event: EventOpts["event"],
  data: any,
) {
  switch (event) {
    case "RoleUpdate":
    case "RoleDelete":
      scheduleSync(socket, String(data?.spaceId ?? data?.space_id));
      break;
    case "SpaceMemberRoleAdd":
    case "SpaceMemberRoleRemove":
      if (String(data?.userId) === socket.userId)
        scheduleSync(socket, String(data?.spaceId ?? data?.space_id));
      break;
    case "SpaceMemberRoleAddBulk":
      if (
        socket.userId &&
        ((data?.userIds ?? []) as unknown[]).map(String).includes(socket.userId)
      )
        scheduleSync(socket, String(data?.spaceId ?? data?.space_id));
      break;
    case "ChannelCreate":
    case "ChannelDelete":
      if (data?.spaceId) scheduleSync(socket, String(data.spaceId));
      break;
    case "ChannelUpdate":
      if (data?.spaceId && !data.lastMessage)
        scheduleSync(socket, String(data.spaceId));
      break;
    case "ChannelUpdateBulk":
    case "ChannelDeleteBulk":
      if (data?.[0]?.spaceId) scheduleSync(socket, String(data[0].spaceId));
      break;
    case "SpaceUpdate":
      scheduleSync(socket, String(data?.id));
      break;
    default:
      break;
  }
}
