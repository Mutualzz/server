import {
  type APIPrivateUser,
  type APISpace,
  ChannelType,
  GatewayCloseCodes,
  RelationshipType,
  type GatewayBotReadyPayload,
  type GatewayPayload,
} from "@mutualzz/types";
import {
  base64UrlDecode,
  getBlockedUserIds,
  getUser,
  loadSpacesForUser,
  prepareReadyData,
  RabbitMQ,
} from "@mutualzz/util";
import { gatewayIdentifyPayload } from "@mutualzz/validators";
import { randomUUID } from "crypto";
import { setupListener } from "../Listener";
import { logger } from "../Logger";
import { saveSession } from "../util";
import { isAccountBlocked } from "../util/AccountStatus";
import { filterSpaceChannels } from "../util/HiddenChannels";
import { getGatewayLogin } from "../util/Login";
import { clearSessionBuffer } from "../util/SessionEventBuffer";
import { SessionRuntime } from "../util/SessionRuntime";
import { setHeartbeat } from "../util/Heartbeat";
import { Send } from "../util/Send";
import type { WebSocket } from "../util/WebSocket";
import { PresenceService } from "../presence/Presence.service.ts";
import { VoiceStateService } from "@mutualzz/gateway/voice/VoiceState.service.ts";
import { CallService } from "../call/Call.service";
import { touchLastSeen } from "../util/LastSeen.ts";
import { createConcurrencyLimit } from "@mutualzz/util/concurrencyLimit.ts";

const MAX_CONCURRENT_LOGINS = 4;

const limitLogins = createConcurrencyLimit(MAX_CONCURRENT_LOGINS);

const filterSpaces = (socket: WebSocket, spaces: APISpace[]) =>
  spaces.map((space) =>
    filterSpaceChannels(
      socket,
      space,
      (space.members?.[0]?.roles ?? []).map((role) => String(role.roleId)),
    ),
  );

const sendBotReady = async (socket: WebSocket, user: APIPrivateUser) => {
  const spaces = await limitLogins(() => loadSpacesForUser(user.id));
  const ready: GatewayBotReadyPayload = {
    sessionId: socket.sessionId,
    user,
    applicationId: user.id,
    spaces: filterSpaces(socket, spaces),
  };

  await Send(socket, {
    op: "Dispatch",
    t: "Ready",
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: ready,
  });

  logger.info(`Bot authenticated: ${socket.sessionId} (bot: ${user.id})`);

  await setupListener.call(socket);
};

export async function onIdentify(this: WebSocket, data: GatewayPayload) {
  if (this.userId) return;

  if (RabbitMQ.isEnabled() && !RabbitMQ.connection)
    return this.close(GatewayCloseCodes.UnknownError, "Events unavailable");

  clearTimeout(this.readyTimeout);

  const identify = gatewayIdentifyPayload.safeParse(data.d);

  const login = identify.success
    ? await getGatewayLogin(identify.data.token)
    : null;
  if (!login) {
    const tokenUserId = identify.success
      ? base64UrlDecode(identify.data.token.split(".")[0] ?? "")
      : "unparseable";

    logger.warn(
      `Identify failed: invalid token (user: ${tokenUserId}, token: …${identify.success ? identify.data.token.slice(-8) : "-"}, ip: ${this.ipAddress}, ua: ${this.userAgent})`,
    );
    await Send(this, {
      op: "InvalidSession",
      d: false,
    });
    return this.close(GatewayCloseCodes.AuthenticationFailed, "Invalid token");
  }

  this.sessionId = randomUUID();

  const user = await getUser(login.userId, true);
  if (!user || isAccountBlocked(user)) {
    logger.error(`User not found for session ${this.sessionId}`);
    await Send(this, {
      op: "InvalidSession",
      d: false,
    });
    return this.close(GatewayCloseCodes.AuthenticationFailed, "Invalid user");
  }

  this.userId = user.id.toString();
  this.restSessionId = login.restSessionId;
  this.bot = login.bot;
  this.sequence = 0;
  this.presences = this.presences ?? new Map();
  this.presenceSubs = new Set();

  await clearSessionBuffer(this.sessionId);

  await saveSession({
    sessionId: this.sessionId,
    userId: user.id,
    seq: this.sequence,
  });

  if (this.readyState !== this.OPEN) return;

  SessionRuntime.register(this);
  setHeartbeat(this);

  await PresenceService.onSocketAuthenticated(this);
  if (this.readyState !== this.OPEN) {
    PresenceService.onSocketClose(this);
    await PresenceService.onDisconnect(this.userId, this.sessionId);
    return;
  }
  void touchLastSeen(this.userId);

  if (this.bot) return sendBotReady(this, user);

  const [readyData, blockedIds] = await Promise.all([
    limitLogins(() => prepareReadyData(user)),
    getBlockedUserIds(this.userId),
  ]);

  for (const channel of readyData.channels) {
    if (
      channel.type === ChannelType.DM ||
      channel.type === ChannelType.GroupDM
    ) {
      for (const recipientId of channel.recipientIds ?? []) {
        if (
          String(recipientId) !== this.userId &&
          !blockedIds.has(String(recipientId))
        ) {
          this.presenceSubs.add(String(recipientId));
        }
      }
    }
  }
  for (const rel of readyData.relationships) {
    if (rel.type !== RelationshipType.Friend) continue;
    const otherId =
      String(rel.userId) === this.userId
        ? String(rel.otherUserId)
        : String(rel.userId);
    this.presenceSubs.add(otherId);
  }

  const spaces = filterSpaces(this, readyData.spaces);

  await Send(this, {
    op: "Dispatch",
    t: "Ready",
    s: SessionRuntime.nextSequence(this.sessionId, this),
    d: {
      ...readyData,
      spaces,
      sessionId: this.sessionId,
      calls: await CallService.listActiveCallsForChannels(
        (readyData.channels ?? [])
          .filter(
            (ch) =>
              ch.type === ChannelType.DM || ch.type === ChannelType.GroupDM,
          )
          .map((ch) => ch.id.toString()),
        this.userId,
      ),
    },
  });

  logger.info(
    `Session authenticated: ${this.sessionId} (user: ${this.userId})`,
  );

  await setupListener.call(this);

  await VoiceStateService.sendRejoinIfNeeded(this);
}
