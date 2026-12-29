import { GatewayCloseCodes, type GatewayPayload } from "@mutualzz/types";
import { getUser, RabbitMQ } from "@mutualzz/util";
import { gatewayResumePayload } from "@mutualzz/validators";
import { setupListener } from "../Listener";
import { logger } from "../Logger";
import {
  canResumeFromSeq,
  getBufferedMaxSeq,
  getDispatchesSince,
} from "../util/SessionEventBuffer";
import { isAccountBlocked } from "../util/AccountStatus";
import { restoreHiddenChannels, syncAllSpaces } from "../util/HiddenChannels";
import { getGatewayLogin } from "../util/Login";
import { Send } from "../util/Send";
import { getSession, saveSession } from "../util/Session";
import { SessionRuntime } from "../util/SessionRuntime";
import { setHeartbeat } from "../util/Heartbeat";
import type { WebSocket } from "../util/WebSocket";
import { PresenceService } from "../presence/Presence.service.ts";
import { VoiceStateService } from "@mutualzz/gateway/voice/VoiceState.service.ts";
import { CallService } from "../call/Call.service";
import { collectVisibleVoiceStates } from "../../util/Helpers";
import { touchLastSeen } from "../util/LastSeen.ts";

async function failResume(socket: WebSocket, reason: string) {
  await Send(socket, {
    op: "InvalidSession",
    d: false,
  });
  return socket.close(GatewayCloseCodes.InvalidSession, reason);
}

export async function onResume(this: WebSocket, data: GatewayPayload) {
  if (RabbitMQ.isEnabled() && !RabbitMQ.connection)
    return this.close(GatewayCloseCodes.UnknownError, "Events unavailable");

  clearTimeout(this.readyTimeout);

  const parsed = gatewayResumePayload.safeParse(data.d);
  if (!parsed.success) {
    return failResume(this, "Invalid payload");
  }

  const resume = parsed.data;
  const clientSeq = resume.seq ?? 0;

  const login = await getGatewayLogin(resume.token);
  if (!login) {
    return failResume(this, "Invalid token");
  }

  const claimedSession = await getSession(resume.sessionId);

  if (!claimedSession || claimedSession.userId !== login.userId) {
    logger.error(`Session not found for resume: ${resume.sessionId}`);
    return failResume(this, "Invalid session");
  }

  const session = (await SessionRuntime.takeOver(resume.sessionId))
    ? ((await getSession(resume.sessionId)) ?? claimedSession)
    : claimedSession;

  const runtimeNext = SessionRuntime.getSequence(resume.sessionId);
  const bufferedMax = await getBufferedMaxSeq(resume.sessionId);
  const serverLastEventSeq = Math.max(
    session.seq,
    bufferedMax ?? 0,
    runtimeNext != null ? Math.max(0, runtimeNext - 1) : 0,
  );

  if (
    !(await canResumeFromSeq(resume.sessionId, clientSeq, serverLastEventSeq))
  ) {
    logger.warn(
      `Resume buffer miss for session ${resume.sessionId} (client seq ${clientSeq}, server seq ${serverLastEventSeq})`,
    );
    await SessionRuntime.destroy(resume.sessionId, { leaveVoice: false });
    return failResume(this, "Resume buffer miss");
  }

  if (this.readyState !== this.OPEN) return;

  this.sessionId = resume.sessionId;
  this.userId = session.userId;
  this.restSessionId = login.restSessionId;
  this.bot = login.bot;

  const claimed = SessionRuntime.claim(resume.sessionId, this);
  if (!claimed) {
    this.sequence = serverLastEventSeq + 1;
  }

  const user = await getUser(this.userId, true);
  if (!user || isAccountBlocked(user)) {
    logger.error(`User not found for resume: ${this.userId}`);
    await SessionRuntime.destroy(resume.sessionId);
    return failResume(this, "Invalid session");
  }

  this.presences = this.presences ?? new Map();
  this.presenceSubs = this.presenceSubs ?? new Set();

  if (!claimed) {
    if (this.readyState !== this.OPEN) return;

    SessionRuntime.register(this);
    await restoreHiddenChannels(this);
    await setupListener.call(this);
    syncAllSpaces(this);
  }

  setHeartbeat(this);

  const missed = await getDispatchesSince(resume.sessionId, clientSeq);

  for (const event of missed) {
    await Send(this, {
      op: "Dispatch",
      t: event.t,
      d: event.d,
      s: event.s,
    });
    this.sequence = Math.max(this.sequence, event.s + 1);
    SessionRuntime.noteSequence(this.sessionId, this.sequence);
  }

  await PresenceService.onSocketAuthenticated(this);
  if (this.readyState !== this.OPEN) {
    PresenceService.onSocketClose(this);
    await PresenceService.onDisconnect(this.userId, this.sessionId);
    return;
  }
  void touchLastSeen(this.userId);

  await saveSession({
    sessionId: this.sessionId,
    userId: user.id,
    seq: Math.max(0, this.sequence - 1),
  });

  await Send(this, {
    op: "Dispatch",
    t: "Resume",
    d: {
      sessionId: this.sessionId,
      seq: this.sequence,
      ...(this.bot
        ? {}
        : {
            calls: await CallService.listActiveCallsForUser(this.userId),
            voiceStates: await collectVisibleVoiceStates(this.userId),
          }),
    },
    s: SessionRuntime.nextSequence(this.sessionId, this),
  });

  logger.info(
    `Session resumed: ${this.sessionId} (replayed ${missed.length} events)`,
  );

  if (!this.bot) await VoiceStateService.sendRejoinIfNeeded(this);
}
