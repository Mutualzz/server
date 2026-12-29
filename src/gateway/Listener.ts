import type { PermissionFlag } from "@mutualzz/bitfield";
import {
  channelRecipientsTable,
  channelsTable,
  db,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  ChannelType,
  GatewayCloseCodes,
  RelationshipType,
  THREAD_CHANNEL_TYPES,
} from "@mutualzz/types";
import {
  ensureEventStream,
  type EventOpts,
  requireSpacePermissions,
  subscribeEvent,
} from "@mutualzz/util";
import { and, eq, notInArray } from "drizzle-orm";
import { logger } from "./Logger";
import { Send, SessionRuntime, type WebSocket } from "./util";
import {
  canSocketReadChannel,
  canSocketViewChannel,
  clearChannelVisibility,
} from "./util/ChannelVisibility";
import { canSeeNsfw, stripNsfwMessagesFor } from "@mutualzz/util/nsfw";
import { canGetEvent, hideContentFromBot } from "./util/Bots";
import { restrictChannelEvent, syncChannelsAfter } from "./util/HiddenChannels";
import {
  recheckMemberList,
  refreshMemberListWindows,
  unsubscribeMemberListsFor,
} from "./opcodes/LazyRequest";

async function dropSession(socket: WebSocket) {
  const live = SessionRuntime.getLiveSocket(socket.sessionId);
  await SessionRuntime.destroy(socket.sessionId, { leaveVoice: false });
  if (!live) return;

  await Send(live, { op: "InvalidSession", d: false }).catch(() => null);
  live.close(GatewayCloseCodes.InvalidSession, "Event stream lost");
}

export function dropAllSessions() {
  for (const socket of SessionRuntime.owners())
    dropSession(socket).catch((error: unknown) => {
      logger.error(
        `Failed to drop session ${socket.sessionId} after losing the event stream:`,
        error,
      );
    });
}

function listen(
  socket: WebSocket,
  id: string,
  handler: (opts: EventOpts) => unknown,
) {
  if (!SessionRuntime.owns(socket)) return;
  socket.events[id]?.();
  socket.events[id] = subscribeEvent(id, handler);
}

export async function setupListener(this: WebSocket) {
  if (!this.userId) {
    logger.debug(
      "[RabbitMQ] setupListener: no userId, skipping listener setup",
    );
    return;
  }

  try {
    // ensure containers exist
    this.events = this.events ?? {};

    const userId = BigInt(this.userId);

    const rows = await db
      .select({
        spaceId: spaceMembersTable.spaceId,
        channelId: channelsTable.id,
      })
      .from(spaceMembersTable)
      .leftJoin(
        channelsTable,
        and(
          eq(channelsTable.spaceId, spaceMembersTable.spaceId),
          notInArray(channelsTable.type, [...THREAD_CHANNEL_TYPES]),
        ),
      )
      .where(eq(spaceMembersTable.userId, userId));

    const consumer = consume.bind(this);

    logger.debug(`[RabbitMQ] setupListener: open for ${this.userId}`);

    try {
      await ensureEventStream();
    } catch (error) {
      logger.error(
        `[RabbitMQ] setupListener: failed to open the event stream: ${error}`,
      );
      await dropSession(this);
      return;
    }

    listen(this, this.userId.toString(), consumer);

    for (const row of rows) {
      const spaceId = row.spaceId.toString();
      if (!this.events[spaceId]) listen(this, spaceId, consumer);
      if (row.channelId)
        listenToSpaceChannel(this, spaceId, row.channelId.toString());
    }

    const dmRows = await db.query.channelRecipientsTable.findMany({
      columns: { channelId: true },
      where: and(
        eq(channelRecipientsTable.userId, userId),
        eq(channelRecipientsTable.closed, false),
      ),
    });

    for (const row of dmRows) {
      const chid = row.channelId.toString();
      if (!this.events[chid]) listen(this, chid, consumer);
    }
  } catch (err) {
    logger.error(`[RabbitMQ] setupListener: `, err);
  }
}

function eventTargetChannelId(opts: EventOpts, routeChannelId: string) {
  const data = opts.data;
  const targetId = opts.event.startsWith("Channel")
    ? data?.id
    : (data?.channelId ?? data?.channel_id);
  return targetId ? String(targetId) : routeChannelId;
}

function isChannelMetadataEvent(opts: EventOpts) {
  if (opts.event === "ChannelDelete") return true;
  return opts.event === "ChannelUpdate" && !opts.data?.lastMessage;
}

function listenToSpaceChannel(
  socket: WebSocket,
  spaceId: string,
  channelId: string,
) {
  socket.spaceChannels ??= new Map();
  const channelIds = socket.spaceChannels.get(spaceId) ?? new Set<string>();
  channelIds.add(channelId);
  socket.spaceChannels.set(spaceId, channelIds);

  listen(socket, channelId, async (opts) => {
    const isSubscribed = () =>
      !!socket.spaceChannels?.get(spaceId)?.has(channelId);
    const targetChannelId = eventTargetChannelId(opts, channelId);
    const isThreadEvent = targetChannelId !== channelId;
    const isAllowed =
      isSubscribed() &&
      ((!isThreadEvent && isChannelMetadataEvent(opts)) ||
        (await canSocketReadChannel(socket, spaceId, targetChannelId))) &&
      isSubscribed();

    if (isAllowed) await consume.call(socket, opts);
  });
}

function cancelSpaceChannelListeners(socket: WebSocket, spaceId: string) {
  for (const channelId of socket.spaceChannels?.get(spaceId) ?? []) {
    const cancelListener = socket.events[channelId];
    delete socket.events[channelId];
    cancelListener?.();
  }

  socket.spaceChannels?.delete(spaceId);
}

const voiceQueues = new WeakMap<WebSocket, Promise<unknown>>();

async function restrictVoiceEvent(
  socket: WebSocket,
  event: EventOpts["event"],
  data: any,
) {
  if (!data?.channelId || String(data.userId ?? "") === socket.userId)
    return data;

  const visible = await canSocketViewChannel(
    socket,
    String(data.spaceId),
    String(data.channelId),
  );
  if (visible) return data;
  if (event === "VoiceStateSync") return null;

  return { userId: data.userId, spaceId: data.spaceId, channelId: null };
}

function queueVoiceEvent(
  socket: WebSocket,
  event: EventOpts["event"],
  data: any,
) {
  const previous = voiceQueues.get(socket) ?? Promise.resolve();
  const restricted = previous.then(() =>
    restrictVoiceEvent(socket, event, data),
  );
  voiceQueues.set(
    socket,
    restricted.catch(() => null),
  );
  return restricted;
}

const INVITE_PERMISSIONS: PermissionFlag[] = ["ManageSpace", "ManageChannels"];

const RESTRICTED_EVENTS: Partial<Record<EventOpts["event"], PermissionFlag[]>> =
  {
    SpaceBanAdd: ["BanMembers"],
    SpaceBanRemove: ["BanMembers"],
    InviteCreate: INVITE_PERMISSIONS,
    InviteUpdate: INVITE_PERMISSIONS,
  };

async function canReceiveEvent(
  socket: WebSocket,
  event: EventOpts["event"],
  data: any,
) {
  const needed = RESTRICTED_EVENTS[event];
  if (!needed || !data?.spaceId) return true;
  if (!socket.userId) return false;
  if (String(data.inviterId ?? "") === socket.userId) return true;

  try {
    await requireSpacePermissions({
      spaceId: String(data.spaceId),
      userId: socket.userId,
      needed,
      mode: "Any",
    });
    return true;
  } catch {
    return false;
  }
}

export async function consume(this: WebSocket, opts: EventOpts) {
  const { data, event } = opts;
  const id = String(data?.id);

  const consumer = consume.bind(this);

  switch (event) {
    case "UserForceLogout": {
      const target = SessionRuntime.getLiveSocket(this.sessionId) ?? this;
      const sessionIds = data?.sessionIds as string[] | undefined;
      if (sessionIds && !sessionIds.includes(target.restSessionId ?? ""))
        return;
      if (
        target.readyState === target.OPEN ||
        target.readyState === target.CONNECTING
      ) {
        target.close(GatewayCloseCodes.ForceLogout, "Session ended");
      }
      return;
    }
    case "ApplicationBotUpdate": {
      if (this.bot) this.bot.flags = BigInt(data.flags);
      break;
    }
    case "SpaceMemberRemove": {
      const spaceId = String(data?.spaceId ?? data?.space_id);
      if (String(data?.userId) === this.userId)
        unsubscribeMemberListsFor(this, spaceId);
      break;
    }
    case "ChannelDelete":
    case "SpaceDelete": {
      if (
        data &&
        typeof data === "object" &&
        ("initiatorId" in data ||
          "ringing" in data ||
          "accepted" in data ||
          "soloTimeoutMs" in data)
      ) {
        break;
      }

      this.events[id]?.();
      delete this.events[id];
      unsubscribeMemberListsFor(this, id);
      if (event === "SpaceDelete") cancelSpaceChannelListeners(this, id);
      break;
    }
    case "ChannelCreate":
    case "SpaceCreate": {
      if (event === "ChannelCreate" && data.spaceId)
        listenToSpaceChannel(this, String(data.spaceId), id);
      else listen(this, id, consumer);

      if (event === "SpaceCreate")
        for (const channel of data.channels ?? [])
          listenToSpaceChannel(this, id, String(channel.id));
      // When a new DM is created mid-session, add recipient(s) to presenceSubs
      // so PresenceBucket.socketsSeeingUser includes this socket going forward.
      if (
        event === "ChannelCreate" &&
        (data.type === ChannelType.DM || data.type === ChannelType.GroupDM)
      ) {
        this.presenceSubs = this.presenceSubs ?? new Set();
        for (const recipientId of data.recipientIds ?? []) {
          if (String(recipientId) !== this.userId) {
            this.presenceSubs.add(String(recipientId));
          }
        }
      }
      break;
    }
    case "RelationshipCreate":
    case "RelationshipUpdate": {
      this.presenceSubs = this.presenceSubs ?? new Set();
      const otherId = data?.otherUserId ?? data?.user?.id;
      if (otherId && String(otherId) !== this.userId) {
        if (data?.type === RelationshipType.Friend)
          this.presenceSubs.add(String(otherId));
        else if (data?.type === RelationshipType.Blocked)
          this.presenceSubs.delete(String(otherId));
      }
      break;
    }
    case "RelationshipDelete": {
      const otherId = data?.otherUserId ?? data?.user?.id;
      if (otherId) this.presenceSubs?.delete(String(otherId));
      break;
    }
    case "ChannelUpdate": {
      if (!data?.lastMessage) clearChannelVisibility(this);
      refreshMemberListWindows(this, data);
      break;
    }
    case "ChannelDeleteBulk": {
      for (const channel of data) {
        const cid = String(channel.id);
        unsubscribeMemberListsFor(this, cid);
        this.events[cid]?.();
        delete this.events[cid];
      }

      break;
    }
    case "ChannelUpdateBulk": {
      clearChannelVisibility(this);
      for (const channel of data) {
        refreshMemberListWindows(this, channel);
      }

      break;
    }
    case "ThreadMembersUpdate": {
      const changedUserIds = [
        ...(data?.addedUserIds ?? []),
        ...(data?.removedUserIds ?? []),
      ].map(String);
      if (this.userId && changedUserIds.includes(this.userId))
        clearChannelVisibility(this);
      break;
    }
    case "RoleUpdate":
    case "RoleDelete": {
      clearChannelVisibility(this);
      const spaceId = String(data?.spaceId ?? data?.space_id);
      recheckMemberList(this, spaceId);
      break;
    }
    case "SpaceMemberRoleAdd":
    case "SpaceMemberRoleRemove": {
      if (String(data?.userId) === this.userId) {
        clearChannelVisibility(this);
        recheckMemberList(this, String(data?.spaceId ?? data?.space_id));
      }
      break;
    }
    case "SpaceMemberRoleAddBulk": {
      const userIds = ((data?.userIds ?? []) as unknown[]).map(String);
      if (this.userId && userIds.includes(this.userId)) {
        clearChannelVisibility(this);
        recheckMemberList(this, String(data?.spaceId ?? data?.space_id));
      }
      break;
    }
    default:
      break;
  }

  if (!canGetEvent(this, event)) return;

  try {
    if (
      event === "PresenceUpdate" &&
      data?.userId &&
      String(data.userId) === String(this.userId)
    ) {
      return;
    }

    if (
      event === "BridgeChat" &&
      data?.source === "app" &&
      String(data.userId ?? "") === this.userId
    )
      return;

    if (!(await canReceiveEvent(this, event, data))) return;

    const isSpaceVoiceEvent =
      (event === "VoiceStateUpdate" || event === "VoiceStateSync") &&
      !!data?.spaceId;
    const outgoing = isSpaceVoiceEvent
      ? await queueVoiceEvent(this, event, data)
      : await restrictChannelEvent(this, event, data);
    const isDropped = data != null && outgoing == null;

    const hidesNsfwPost =
      !isDropped &&
      !!this.userId &&
      (event === "PostCreate" || event === "PostUpdate") &&
      outgoing?.nsfw === true &&
      String(outgoing.authorId) !== this.userId &&
      !(await canSeeNsfw(this.userId));

    if (hidesNsfwPost) {
      if (event === "PostUpdate")
        await Send(this, {
          op: "Dispatch",
          t: "PostDelete",
          d: { id: outgoing.id },
          s: SessionRuntime.nextSequence(this.sessionId, this),
        });
      return;
    }

    const visibleOutgoing =
      !isDropped &&
      this.userId &&
      (event === "MessageCreate" ||
        event === "MessageUpdate" ||
        event === "PostCreate" ||
        event === "PostUpdate")
        ? (await stripNsfwMessagesFor([outgoing], this.userId))[0]
        : outgoing;

    if (!isDropped)
      await Send(this, {
        op: "Dispatch",
        t: event,
        d: hideContentFromBot(this, visibleOutgoing),
        s: SessionRuntime.nextSequence(this.sessionId, this),
      });
    syncChannelsAfter(this, event, data);
  } catch (err) {
    logger.error("[RabbitMQ] Common error:", err);
  }
}
