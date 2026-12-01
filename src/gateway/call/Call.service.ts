import {
  CALL_RING_TIMEOUT_MS,
  CALL_SOLO_TIMEOUT_MS,
  ChannelType,
  MessageType,
  type APICall,
  type CallRespondAction,
  type Snowflake,
  type VoiceClient,
} from "@mutualzz/types";
import {
  channelRecipientsTable,
  channelsTable,
  db,
  messagesTable,
} from "@mutualzz/database";
import { emitEvent } from "@mutualzz/util";
import { getBlockedUserIds } from "@mutualzz/util/blocks.ts";
import { and, eq } from "drizzle-orm";
import { messageFlags } from "@mutualzz/bitfield";
import { Logger } from "@mutualzz/logger";
import { Snowflake as SnowflakeUtil } from "../../util/Snowflake";
import { createSystemMessage, getSystemUser } from "../../util/systemUser";
import { getUser, setChannelLastMessageId } from "../../util/Helpers";
import {
  cancelCallPushNotifications,
  sendCallPushNotifications,
} from "../../util/PushNotifications";
import type { WebSocket } from "../util/WebSocket";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import { VoiceStateRedis } from "../voice/VoiceState.redis";
import { VoiceStateService } from "../voice/VoiceState.service";
import type { VoiceState } from "../voice/VoiceState.types";
import { CallRedis } from "./Call.redis";

const logger = new Logger({ tag: "CallService" });

const SOLO_EPHEMERAL =
  "You can't stay in this channel that long — bandwidth doesn't grow on trees.";

function formatCallDuration(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    if (minutes > 0) {
      return `${hours} hour${hours === 1 ? "" : "s"}, ${minutes} minute${minutes === 1 ? "" : "s"}`;
    }
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }

  if (minutes > 0) {
    if (seconds > 0 && minutes < 10) {
      return `${minutes} minute${minutes === 1 ? "" : "s"}, ${seconds} second${seconds === 1 ? "" : "s"}`;
    }
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }

  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

function voiceClientFromUa(socket: WebSocket): VoiceClient | undefined {
  const ua = socket.userAgent?.toLowerCase() ?? "";
  if (ua.includes("mutualzz-mobile") || ua.includes("expo")) return "mobile";
  if (ua.includes("mutualzz-desktop") || ua.includes("electron"))
    return "desktop";
  if (ua) return "web";
  return undefined;
}

async function resolveJoinMute(
  userId: Snowflake,
  requested?: { selfMute?: boolean; selfDeaf?: boolean },
) {
  const existing = await VoiceStateRedis.getState(userId);
  return {
    selfMute:
      requested?.selfMute === true
        ? true
        : requested?.selfMute === false
          ? false
          : (existing?.selfMute ?? false),
    selfDeaf:
      requested?.selfDeaf === true
        ? true
        : requested?.selfDeaf === false
          ? false
          : (existing?.selfDeaf ?? false),
  };
}

interface EndCallOptions {
  reason: string;
  persistEnded: boolean;
  missed: boolean;
  maxOccupants?: number;
}

const wasAnswered = (call: APICall) =>
  !!call.connected || call.accepted.length > 1;

const resolveStatus = (call: APICall) =>
  !call.connected && call.ringing.length > 0 ? "ringing" : "active";

function startRinging(call: APICall, userId: string) {
  call.ringing = [...call.ringing, userId];
  call.ringingSince = { ...call.ringingSince, [userId]: Date.now() };
}

function stopRinging(call: APICall, userId: string) {
  call.ringing = call.ringing.filter((id) => id !== userId);
  if (call.ringingSince) delete call.ringingSince[userId];
}

function removeFromCall(call: APICall, userId: string) {
  stopRinging(call, userId);
  call.accepted = call.accepted.filter((id) => id !== userId);
}

function expireRings(call: APICall, now: number) {
  for (const userId of [...call.ringing]) {
    const since = call.ringingSince?.[userId] ?? call.createdAt;
    if (now - since >= CALL_RING_TIMEOUT_MS) stopRinging(call, userId);
  }
}

function applyOccupants(call: APICall, states: VoiceState[]) {
  let someoneJoined = false;

  for (const state of states) {
    const userId = String(state.userId);
    stopRinging(call, userId);
    if (call.accepted.includes(userId)) continue;
    call.accepted.push(userId);
    someoneJoined = true;
  }

  if (states.length >= 2) {
    call.connected = true;
    call.aloneSince = null;
  } else if (
    states.length === 1 &&
    (call.aloneSince == null || someoneJoined)
  ) {
    call.aloneSince = Date.now();
  }
}

export class CallService {
  static async createCall(
    socket: WebSocket,
    channelId: Snowflake,
    silent = false,
    mute?: { selfMute?: boolean; selfDeaf?: boolean },
  ) {
    if (!socket.userId || !socket.sessionId) return;

    const userId = socket.userId;
    const canJoin = await this.canJoinDmCall(channelId, userId);
    if (!canJoin) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to start call" },
      });
      return;
    }

    const joinMute = await resolveJoinMute(userId, mute);

    if (await this.isOnMinecraftVoice(userId)) {
      await Send(socket, {
        op: "System",
        d: { message: "Leave Minecraft voice before starting a call" },
      });
      return;
    }

    const existing = await CallRedis.getByChannel(channelId);
    if (existing) {
      const occupants = await VoiceStateRedis.listChannelStates(
        null,
        channelId,
      );
      if (occupants.length === 0) {
        await this.endCall(existing, {
          reason: "empty",
          persistEnded: false,
          missed: false,
          maxOccupants: 0,
        });
        const still = await CallRedis.getByChannel(channelId);
        if (still && String(still.id) === String(existing.id)) {
          await CallRedis.delete(still);
        }
      } else {
        await this.joinExistingCall(socket, existing, channelId, joinMute);
        return;
      }
    }

    const [recipients, blockedIds] = await Promise.all([
      this.listOpenRecipientIds(channelId),
      getBlockedUserIds(String(userId)),
    ]);
    const ringing = silent
      ? []
      : recipients.filter(
          (id) => String(id) !== String(userId) && !blockedIds.has(String(id)),
        );

    if (!silent && ringing.length === 0) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to start call" },
      });
      return;
    }

    const now = Date.now();
    const call: APICall = {
      id: SnowflakeUtil.generate(),
      channelId: String(channelId),
      initiatorId: String(userId),
      status: silent || ringing.length === 0 ? "active" : "ringing",
      silent,
      ringing: ringing.map(String),
      ringingSince: Object.fromEntries(
        ringing.map((ringUserId) => [String(ringUserId), now]),
      ),
      accepted: [String(userId)],
      createdAt: now,
      aloneSince: now,
      soloTimeoutMs: CALL_SOLO_TIMEOUT_MS,
      connected: false,
    };

    const created = await CallRedis.create(call);
    if (!created) {
      const raced = await CallRedis.getByChannel(channelId);
      if (raced) {
        await this.joinExistingCall(socket, raced, channelId, joinMute);
      }
      return;
    }

    const cancelUser = await CallRedis.consumeCancelIntent(channelId);
    if (cancelUser && cancelUser === String(userId)) {
      await this.endCall(call, {
        reason: "cancelled",
        persistEnded: false,
        missed: false,
      });
      return;
    }

    await VoiceStateService.handleVoiceStateUpdate(socket, {
      spaceId: null,
      channelId,
      selfMute: joinMute.selfMute,
      selfDeaf: joinMute.selfDeaf,
      client: voiceClientFromUa(socket),
    });

    if (!(await this.isUserInDmVoice(userId, channelId))) {
      await this.endCall(call, {
        reason: "failed",
        persistEnded: false,
        missed: false,
      });
      await this.kickChannelOccupants(channelId);
      await Send(socket, {
        op: "System",
        d: { message: "Unable to start call" },
      });
      return;
    }

    const live = await CallRedis.get(call.id);
    if (!live || live.status === "ended") {
      await this.kickChannelOccupants(channelId);
      await Send(socket, {
        op: "System",
        d: { message: "Unable to start call" },
      });
      return;
    }

    await emitEvent({
      event: "CallCreate",
      channel_id: String(channelId),
      data: live,
    });

    if (!silent) {
      await Promise.all(
        live.ringing.map((ringUserId) =>
          emitEvent({
            event: "CallCreate",
            user_id: ringUserId,
            data: live,
          }),
        ),
      );

      void this.sendRingPush(live).catch((err) => {
        logger.warn("Failed to send call push", err);
      });
    }
  }

  static async respond(
    socket: WebSocket,
    callId: Snowflake,
    action: CallRespondAction,
    mute?: { selfMute?: boolean; selfDeaf?: boolean },
  ) {
    if (!socket.userId || !socket.sessionId) return;

    const userId = String(socket.userId);
    let call = await CallRedis.get(callId);
    if (!call && String(callId).startsWith("pending:")) {
      const channelId = String(callId).slice("pending:".length);
      call = await CallRedis.getByChannel(channelId);
      if ((!call || call.status === "ended") && action === "cancel") {
        if (await this.canJoinDmCall(channelId, userId))
          await CallRedis.setCancelIntent(channelId, userId);
        return;
      }
    }
    if (!call || call.status === "ended") {
      if (action === "cancel") {
        const channelId = String(callId).startsWith("pending:")
          ? String(callId).slice("pending:".length)
          : null;
        if (channelId && (await this.canJoinDmCall(channelId, userId))) {
          await CallRedis.setCancelIntent(channelId, userId);
        }
      }
      return;
    }

    if (action === "accept") {
      await CallRedis.clearCancelIntent(call.channelId);
      await this.accept(socket, call, userId, mute);
      return;
    }

    if (action === "decline") {
      await this.decline(call, userId);
      return;
    }

    if (String(call.initiatorId) !== userId) return;
    await this.cancel(call);
  }

  static async onVoiceOccupancyChanged(channelId: Snowflake) {
    try {
      const current = await CallRedis.getByChannel(channelId);
      if (!current || current.status === "ended") return;

      let isEmpty = false;
      const call = await this.updateCall(current.id, async (latest) => {
        const states = await VoiceStateRedis.listChannelStates(null, channelId);
        isEmpty = states.length === 0;
        applyOccupants(latest, states);
      });

      if (call && isEmpty) await this.endEmptyCall(call);
    } catch (err) {
      logger.warn("Failed to update call occupancy", err);
    }
  }

  static async sweepTimeouts() {
    const callIds = await CallRedis.listActiveCallIds();

    for (const callId of callIds) {
      try {
        await this.sweepCall(callId);
      } catch (err) {
        logger.warn(`Failed to sweep call ${callId}`, err);
      }
    }
  }

  private static async sweepCall(callId: Snowflake) {
    const current = await CallRedis.get(callId);
    if (!current) {
      await CallRedis.dropActive(callId);
      return;
    }

    const now = Date.now();
    let states: VoiceState[] = [];
    const call = await this.updateCall(callId, async (latest) => {
      states = await VoiceStateRedis.listChannelStates(null, latest.channelId);
      applyOccupants(latest, states);
      expireRings(latest, now);
    });
    if (!call || states.length >= 2) return;

    if (states.length === 0) {
      if (now - call.createdAt >= 2_000) await this.endEmptyCall(call);
      return;
    }

    const answered = wasAnswered(call);
    const missed = !call.silent && !answered;
    const nobodyAnswered = missed && call.ringing.length === 0;
    const aloneTooLong =
      call.aloneSince != null && now - call.aloneSince >= call.soloTimeoutMs;
    if (!nobodyAnswered && !aloneTooLong) return;

    const ended = await this.endCall(call, {
      reason: missed ? "ring_timeout" : "solo_timeout",
      persistEnded: answered,
      missed,
      maxOccupants: 1,
    });

    if (ended && !missed)
      await this.sendEphemeral(
        call.channelId,
        String(states[0].userId),
        SOLO_EPHEMERAL,
      );
  }

  private static async updateCall(
    callId: Snowflake,
    mutate: (call: APICall) => Promise<void> | void,
  ): Promise<APICall | null> {
    return CallRedis.withLock(callId, async () => {
      const call = await CallRedis.get(callId);
      if (!call || call.status === "ended") return null;

      const before = JSON.stringify(call);
      const previousRinging = [...call.ringing];
      const previousAccepted = [...call.accepted];

      await mutate(call);
      call.status = resolveStatus(call);

      if (JSON.stringify(call) === before) return call;
      if (!(await CallRedis.save(call))) return null;

      await emitEvent({
        event: "CallUpdate",
        channel_id: call.channelId,
        data: call,
      });

      const removedIds = new Set([
        ...previousRinging.filter((id) => !call.ringing.includes(id)),
        ...previousAccepted.filter((id) => !call.accepted.includes(id)),
      ]);
      await Promise.all(
        [...removedIds].map((userId) =>
          emitEvent({ event: "CallUpdate", user_id: userId, data: call }),
        ),
      );
      this.cancelPush(call, [...removedIds]);

      return call;
    });
  }

  private static cancelPush(call: APICall, recipientIds: string[]) {
    if (recipientIds.length === 0) return;

    void cancelCallPushNotifications({
      callId: call.id,
      channelId: call.channelId,
      recipientIds,
    }).catch((err) => {
      logger.warn("Failed to cancel call push", err);
    });
  }

  static async listActiveCallsForChannels(
    channelIds: Snowflake[],
    _userId?: Snowflake,
  ) {
    return CallRedis.listCallsForChannels(channelIds);
  }

  static async listActiveCallsForUser(userId: Snowflake) {
    const callIds = await CallRedis.listActiveCallIds();
    const calls: APICall[] = [];
    const uid = String(userId);

    for (const callId of callIds) {
      const call = await CallRedis.get(callId);
      if (!call || call.status === "ended") {
        if (!call) await CallRedis.dropActive(callId);
        continue;
      }

      const isParticipant =
        call.accepted.includes(uid) ||
        call.ringing.includes(uid) ||
        String(call.initiatorId) === uid;

      if (isParticipant) {
        calls.push(call);
        continue;
      }

      if (
        call.status === "active" &&
        (await this.canJoinDmCall(call.channelId, uid))
      ) {
        calls.push(call);
      }
    }

    return calls;
  }

  static async detachUserFromCall(channelId: Snowflake, userId: Snowflake) {
    const call = await CallRedis.getByChannel(channelId);
    if (!call || call.status === "ended") return;

    const uid = String(userId);
    const inRinging = call.ringing.includes(uid);
    const inAccepted = call.accepted.includes(uid);
    const isInitiator = String(call.initiatorId) === uid;
    if (!inRinging && !inAccepted && !isInitiator) return;

    const channel = await db.query.channelsTable.findFirst({
      where: eq(channelsTable.id, BigInt(call.channelId)),
    });
    const isDm = channel?.type === ChannelType.DM;

    if (isDm && inRinging && !isInitiator) {
      await this.decline(call, uid);
      return;
    }

    const states = await VoiceStateRedis.listChannelStates(null, channelId);
    const othersInVoice = states.filter((s) => String(s.userId) !== uid);

    if (isDm && othersInVoice.length === 0) {
      await this.cancel(call);
      return;
    }

    const updated = await this.updateCall(call.id, (latest) =>
      removeFromCall(latest, uid),
    );

    if (
      updated &&
      updated.ringing.length === 0 &&
      updated.accepted.length === 0
    )
      await this.endCall(updated, {
        reason: "empty",
        persistEnded: false,
        missed: false,
        maxOccupants: 0,
      });
  }

  static async notifyUserOfActiveCall(channelId: Snowflake, userId: Snowflake) {
    const current = await CallRedis.getByChannel(channelId);
    if (!current || current.status === "ended") return;

    const uid = String(userId);
    let startedRinging = false;
    const call = await this.updateCall(current.id, (latest) => {
      if (
        latest.status !== "ringing" ||
        latest.silent ||
        latest.ringing.includes(uid) ||
        String(latest.initiatorId) === uid
      )
        return;
      startRinging(latest, uid);
      startedRinging = true;
    });
    if (!call) return;

    if (startedRinging)
      void this.sendRingPush(call, [uid]).catch((err) => {
        logger.warn("Failed to send call push", err);
      });

    await emitEvent({
      event: "CallCreate",
      user_id: uid,
      data: call,
    });
  }

  static async endCallForChannel(
    channelId: Snowflake,
    reason = "channel_deleted",
  ) {
    const call = await CallRedis.getByChannel(channelId);
    if (!call || call.status === "ended") return;
    await this.endCall(call, {
      reason,
      persistEnded: wasAnswered(call),
      missed: false,
    });
  }

  private static async joinExistingCall(
    socket: WebSocket,
    call: APICall,
    channelId: Snowflake,
    joinMute: { selfMute: boolean; selfDeaf: boolean },
  ) {
    const latest = await CallRedis.get(call.id);
    if (!latest || latest.status === "ended") {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    await VoiceStateService.handleVoiceStateUpdate(socket, {
      spaceId: null,
      channelId,
      selfMute: joinMute.selfMute,
      selfDeaf: joinMute.selfDeaf,
      client: voiceClientFromUa(socket),
    });

    if (!(await this.isUserInDmVoice(socket.userId!, channelId))) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    const live = await CallRedis.get(call.id);
    if (!live || live.status === "ended") {
      await VoiceStateService.kickMemberFromVoice(
        null,
        socket.userId!,
        "call ended",
        channelId,
      );
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    await Send(socket, {
      op: "Dispatch",
      t: "CallCreate",
      s: SessionRuntime.nextSequence(socket.sessionId, socket),
      d: live,
    });

    this.cancelPush(live, [String(socket.userId)]);
  }

  private static async isUserInDmVoice(
    userId: Snowflake,
    channelId: Snowflake,
  ) {
    const joined = await VoiceStateRedis.getState(userId);
    return (
      !!joined?.channelId &&
      String(joined.channelId) === String(channelId) &&
      joined.spaceId == null
    );
  }

  private static async accept(
    socket: WebSocket,
    call: APICall,
    userId: string,
    mute?: { selfMute?: boolean; selfDeaf?: boolean },
  ) {
    if (await this.isOnMinecraftVoice(userId)) {
      await Send(socket, {
        op: "System",
        d: { message: "Leave Minecraft voice before joining a call" },
      });
      return;
    }

    const canJoin = await this.canJoinDmCall(call.channelId, userId);
    if (!canJoin) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    if (
      !call.ringing.includes(userId) &&
      !call.accepted.includes(userId) &&
      String(call.initiatorId) !== userId
    ) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    const joinMute = await resolveJoinMute(userId, mute);

    await VoiceStateService.handleVoiceStateUpdate(socket, {
      spaceId: null,
      channelId: call.channelId,
      selfMute: joinMute.selfMute,
      selfDeaf: joinMute.selfDeaf,
      client: voiceClientFromUa(socket),
    });

    const joined = await VoiceStateRedis.getState(userId);
    if (
      !joined?.channelId ||
      String(joined.channelId) !== String(call.channelId) ||
      joined.spaceId != null
    ) {
      await Send(socket, {
        op: "System",
        d: { message: "Unable to join call" },
      });
      return;
    }

    const updated = await this.updateCall(call.id, async (latest) => {
      stopRinging(latest, userId);
      if (!latest.accepted.includes(userId)) latest.accepted.push(userId);
      applyOccupants(
        latest,
        await VoiceStateRedis.listChannelStates(null, latest.channelId),
      );
    });

    if (!updated) {
      await VoiceStateService.kickMemberFromVoice(
        null,
        userId,
        "call ended",
        call.channelId,
      );
      return;
    }

    this.cancelPush(updated, [userId]);
  }

  private static async decline(call: APICall, userId: string) {
    const inRinging = call.ringing.includes(userId);
    const inAccepted = call.accepted.includes(userId);

    if (!inRinging && !inAccepted) return;

    if (!inRinging) {
      await VoiceStateService.kickMemberFromVoice(
        null,
        userId,
        "left call",
        call.channelId,
      );

      const updated = await this.updateCall(call.id, (latest) =>
        removeFromCall(latest, userId),
      );
      if (
        updated &&
        updated.ringing.length === 0 &&
        updated.accepted.length === 0
      )
        await this.endCall(updated, {
          reason: "empty",
          persistEnded: !!updated.connected,
          missed: false,
          maxOccupants: 0,
        });
      return;
    }

    const channel = await db.query.channelsTable.findFirst({
      where: eq(channelsTable.id, BigInt(call.channelId)),
    });

    if (channel?.type !== ChannelType.DM) {
      const updated = await this.updateCall(call.id, (latest) =>
        stopRinging(latest, userId),
      );
      if (!updated || updated.ringing.length > 0 || updated.accepted.length > 1)
        return;
    }

    await this.endCall(call, {
      reason: "declined",
      persistEnded: false,
      missed: !call.silent,
      maxOccupants: 1,
    });
  }

  private static async cancel(call: APICall) {
    const states = await VoiceStateRedis.listChannelStates(
      null,
      call.channelId,
    );

    if (states.length >= 2) {
      await this.updateCall(call.id, (latest) => {
        for (const userId of [...latest.ringing]) stopRinging(latest, userId);
        latest.connected = true;
      });
      return;
    }

    const cancelledWhileRinging = call.status === "ringing";
    await this.endCall(call, {
      reason: cancelledWhileRinging ? "cancelled" : "empty",
      persistEnded: !cancelledWhileRinging && wasAnswered(call),
      missed: false,
      maxOccupants: 1,
    });
  }

  private static async kickChannelOccupants(channelId: Snowflake) {
    const states = await VoiceStateRedis.listChannelStates(null, channelId);
    for (const state of states) {
      await VoiceStateService.kickMemberFromVoice(
        null,
        state.userId,
        "call ended",
        channelId,
      );
    }
  }

  private static async endEmptyCall(call: APICall) {
    const emptyWhileRinging = call.status === "ringing";
    await this.endCall(call, {
      reason: emptyWhileRinging ? "cancelled" : "empty",
      persistEnded: !emptyWhileRinging && wasAnswered(call),
      missed: false,
      maxOccupants: 0,
    });
  }

  private static async endCall(
    call: APICall,
    options: EndCallOptions,
  ): Promise<boolean> {
    const current = await CallRedis.withLock(call.id, async () => {
      const latest = await CallRedis.get(call.id);
      if (!latest || latest.status === "ended") return null;

      if (options.maxOccupants != null) {
        const occupants = await VoiceStateRedis.listChannelStates(
          null,
          latest.channelId,
        );
        if (occupants.length > options.maxOccupants) return null;
      }

      await CallRedis.delete(latest);
      return latest;
    });
    if (!current) return false;

    const participantIds = new Set<string>([
      String(current.initiatorId),
      ...current.accepted.map(String),
      ...current.ringing.map(String),
    ]);
    const ended: APICall = {
      ...current,
      status: "ended",
      ringing: [],
      ringingSince: {},
    };

    await emitEvent({
      event: "CallDelete",
      channel_id: ended.channelId,
      data: { ...ended, reason: options.reason },
    });

    await Promise.all(
      [...participantIds].map((participantId) =>
        emitEvent({
          event: "CallDelete",
          user_id: participantId,
          data: { ...ended, reason: options.reason },
        }),
      ),
    );

    await this.kickChannelOccupants(ended.channelId);

    void VoiceStateService.emitChannelVoiceStateSync(null, ended.channelId);

    this.cancelPush(ended, [...participantIds]);

    if (options.missed) {
      const initiator = await getUser(current.initiatorId);
      const displayName =
        initiator?.globalName || initiator?.username || "Someone";
      await this.persistCallMessage(
        current.channelId,
        `Missed call from ${displayName}`,
        MessageType.CallMissed,
      );
    } else if (options.persistEnded) {
      const lasted = formatCallDuration(Date.now() - current.createdAt);
      await this.persistCallMessage(
        current.channelId,
        `Call ended — lasted ${lasted}`,
        MessageType.CallEnded,
      );
    }

    return true;
  }

  private static async persistCallMessage(
    channelId: Snowflake,
    content: string,
    type: MessageType.CallMissed | MessageType.CallEnded,
  ) {
    try {
      const systemUser = await getSystemUser();
      if (!systemUser) {
        logger.warn("Failed to persist call message: missing system user");
        return;
      }

      const messageId = BigInt(SnowflakeUtil.generate());

      const inserted = await db
        .insert(messagesTable)
        .values({
          id: messageId,
          authorId: BigInt(systemUser.id),
          channelId: BigInt(channelId),
          content,
          type,
          flags: 0n,
          embeds: [],
          codedLinks: [],
          attachments: [],
          expressionIds: [],
          mentions: [],
        })
        .returning()
        .then((rows) => rows[0]);

      if (!inserted) return;

      await setChannelLastMessageId(String(channelId), messageId.toString());

      await emitEvent({
        event: "MessageCreate",
        channel_id: String(channelId),
        data: {
          id: messageId.toString(),
          type,
          content,
          flags: 0n,
          edited: false,
          embeds: [],
          codedLinks: [],
          attachments: [],
          mentions: [],
          nonce: null,
          spaceId: null,
          channelId: String(channelId),
          authorId: String(systemUser.id),
          author: systemUser,
          createdAt: inserted.createdAt,
          updatedAt: inserted.updatedAt,
        },
      });
    } catch (err) {
      logger.warn("Failed to persist call message", err);
    }
  }

  private static async sendEphemeral(
    channelId: Snowflake,
    userId: Snowflake,
    content: string,
  ) {
    try {
      const sysMsg = await createSystemMessage(
        channelId,
        content,
        messageFlags.Ephemeral,
      );
      await emitEvent({
        event: "MessageCreate",
        user_id: String(userId),
        data: sysMsg,
      });
    } catch (err) {
      logger.warn("Failed to send call ephemeral", err);
    }
  }

  private static async sendRingPush(
    call: APICall,
    recipientIds: string[] = call.ringing,
  ) {
    const live = await CallRedis.get(call.id);
    if (!live || live.status === "ended" || live.ringing.length === 0) return;

    const channel = await db.query.channelsTable.findFirst({
      where: eq(channelsTable.id, BigInt(live.channelId)),
    });
    if (!channel) return;
    if (
      channel.type !== ChannelType.DM &&
      channel.type !== ChannelType.GroupDM
    ) {
      return;
    }

    const caller = await getUser(live.initiatorId);
    const callerName = caller?.globalName || caller?.username || "Someone";

    await sendCallPushNotifications({
      callId: live.id,
      channelId: live.channelId,
      channelType: channel.type,
      callerId: live.initiatorId,
      callerName,
      recipientIds: live.ringing.filter((id) => recipientIds.includes(id)),
    });
  }

  private static async isOnMinecraftVoice(userId: Snowflake) {
    const state = await VoiceStateRedis.getState(userId);
    return !!state?.channelId && state.client === "minecraft";
  }

  private static async canJoinDmCall(channelId: Snowflake, userId: Snowflake) {
    const channel = await db.query.channelsTable.findFirst({
      where: eq(channelsTable.id, BigInt(channelId)),
    });

    if (
      !channel ||
      (channel.type !== ChannelType.DM && channel.type !== ChannelType.GroupDM)
    ) {
      return false;
    }

    const recipient = await db.query.channelRecipientsTable.findFirst({
      where: and(
        eq(channelRecipientsTable.channelId, BigInt(channelId)),
        eq(channelRecipientsTable.userId, BigInt(userId)),
        eq(channelRecipientsTable.closed, false),
      ),
    });

    if (!recipient) return false;
    if (channel.type === ChannelType.GroupDM) return true;

    const [others, blockedIds] = await Promise.all([
      db.query.channelRecipientsTable.findMany({
        columns: { userId: true },
        where: eq(channelRecipientsTable.channelId, BigInt(channelId)),
      }),
      getBlockedUserIds(String(userId)),
    ]);

    return !others.some((other) => blockedIds.has(other.userId.toString()));
  }

  private static async listOpenRecipientIds(channelId: Snowflake) {
    const rows = await db
      .select({ userId: channelRecipientsTable.userId })
      .from(channelRecipientsTable)
      .where(
        and(
          eq(channelRecipientsTable.channelId, BigInt(channelId)),
          eq(channelRecipientsTable.closed, false),
        ),
      );

    return rows.map((row) => row.userId.toString());
  }
}
