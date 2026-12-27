import {
  bridgeMembersTable,
  bridgesTable,
  db,
  spaceMembersTable,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { emitEvent, fireAndForget, Snowflake } from "@mutualzz/util";
import { remoteVoid } from "@mutualzz/util/Services.ts";
import { and, eq, isNull } from "drizzle-orm";
import { subscribeBridge } from "./BridgeBus";
import { isBridgeOnline } from "./SessionRegistry";
import type {
  MinecraftAdvancementDetails,
  MinecraftPrisonDetails,
} from "@mutualzz/validators";
import type { BridgeEvent, BridgeSource, PersistedBridgeEvent } from "./types";

const logger = new Logger({ tag: "AppBridgePeer" });

export interface GatewayBridgeChatPayload {
  id: string;
  bridgeId: string;
  serverId: string;
  source: BridgeSource;
  name: string;
  content: string;
  uuid?: string;
  userId?: string;
  avatarUrl?: string;
  at: string;
}

export interface GatewayBridgePlayerPayload {
  id: string;
  bridgeId: string;
  serverId: string;
  source: BridgeSource;
  name: string;
  uuid?: string;
  userId?: string;
  at: string;
}

export interface GatewayBridgeGameEventPayload extends GatewayBridgePlayerPayload {
  kind: "death" | "advancement" | "prison";
  content: string;
  advancement?: MinecraftAdvancementDetails;
  prison?: MinecraftPrisonDetails;
}

export interface GatewayBridgeVoicePayload {
  id: string;
  bridgeId: string;
  serverId: string;
  source: BridgeSource;
  name: string;
  uuid?: string;
  userId?: string;
  channelId?: string;
  channelName?: string;
  room?: string;
  at: string;
}

export interface GatewayBridgePresencePayload {
  bridgeId: string;
  players: { uuid: string; name: string; serverId: string }[];
}

type GatewayBridgeEventName =
  | "BridgeChat"
  | "BridgeJoin"
  | "BridgeLeave"
  | "BridgeVoiceJoin"
  | "BridgeVoiceLeave"
  | "BridgePresence"
  | "BridgeGameEvent"
  | "BridgeServerStatus"
  | "BridgeUpdate"
  | "BridgeServersUpdate";

const GATEWAY_EVENT_BY_TYPE = {
  JOIN: "BridgeJoin",
  LEAVE: "BridgeLeave",
  VOICE_JOIN: "BridgeVoiceJoin",
  VOICE_LEAVE: "BridgeVoiceLeave",
} as const satisfies Record<string, GatewayBridgeEventName>;

const gatewayBase = (event: PersistedBridgeEvent) => ({
  id: event.sourceId ?? event.data.sourceId ?? Snowflake.generate(),
  bridgeId: event.data.bridgeId,
  serverId: event.data.serverId,
  source: event.data.source,
  name: event.data.name,
  uuid: event.data.uuid,
  userId: event.data.userId,
  at: new Date().toISOString(),
});

class LocalBridgePeer {
  private static unsubscribers = new Map<string, () => void>();
  /** bridgeId → bridge members who are not members of the bridge's space */
  private static outsidersByBridge = new Map<string, Set<string>>();
  private static spaceIdByBridge = new Map<string, string>();
  private static refreshTimer: ReturnType<typeof setInterval> | null = null;
  private static started = false;

  static async start() {
    if (this.started) return;
    this.started = true;
    await this.reloadBridges();
    this.refreshTimer = setInterval(() => {
      void this.reloadBridges();
    }, 60_000);
    logger.info("App bridge peer started");
  }

  static stop() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    for (const unsub of this.unsubscribers.values()) unsub();
    this.unsubscribers.clear();
    this.outsidersByBridge.clear();
    this.spaceIdByBridge.clear();
    this.started = false;
  }

  static addOutsider(bridgeId: string, userId: string) {
    const outsiders = this.outsidersByBridge.get(bridgeId) ?? new Set<string>();
    outsiders.add(userId);
    this.outsidersByBridge.set(bridgeId, outsiders);
  }

  static removeOutsider(bridgeId: string, userId: string) {
    const outsiders = this.outsidersByBridge.get(bridgeId);
    if (!outsiders) return;
    outsiders.delete(userId);
    if (outsiders.size === 0) this.outsidersByBridge.delete(bridgeId);
  }

  static emitBridgeUpdate(
    bridgeId: string,
    data: { id: string; name: string; status: number },
  ) {
    this.emitToRecipients(bridgeId, "BridgeUpdate", data);
  }

  static emitBridgeServersUpdate(
    bridgeId: string,
    changed: {
      pairedServerId?: string;
      bans?: boolean;
      members?: boolean;
      inventories?: boolean;
      created?: boolean;
      deleted?: boolean;
    } = {},
  ) {
    const spaceId = this.spaceIdByBridge.get(bridgeId);
    if (!spaceId) return;
    this.emitToRecipients(bridgeId, "BridgeServersUpdate", {
      bridgeId,
      spaceId,
      hubConnected: isBridgeOnline(bridgeId),
      ...changed,
    });
  }

  static async reloadBridges() {
    const rows = await db.query.bridgesTable.findMany();
    const activeBridgeIds = new Set(
      rows.filter((row) => row.status === 0).map((row) => row.id.toString()),
    );

    const outsiderRows = await db
      .select({
        bridgeId: bridgeMembersTable.bridgeId,
        userId: bridgeMembersTable.userId,
      })
      .from(bridgeMembersTable)
      .innerJoin(bridgesTable, eq(bridgesTable.id, bridgeMembersTable.bridgeId))
      .leftJoin(
        spaceMembersTable,
        and(
          eq(spaceMembersTable.spaceId, bridgesTable.spaceId),
          eq(spaceMembersTable.userId, bridgeMembersTable.userId),
        ),
      )
      .where(isNull(spaceMembersTable.userId));

    const outsidersByBridge = new Map<string, Set<string>>();
    for (const row of outsiderRows) {
      const bridgeId = row.bridgeId.toString();
      const outsiders = outsidersByBridge.get(bridgeId) ?? new Set<string>();
      outsiders.add(row.userId.toString());
      outsidersByBridge.set(bridgeId, outsiders);
    }

    for (const [bridgeId, unsub] of this.unsubscribers) {
      if (!activeBridgeIds.has(bridgeId)) {
        unsub();
        this.unsubscribers.delete(bridgeId);
      }
    }

    this.outsidersByBridge = outsidersByBridge;
    this.spaceIdByBridge = new Map(
      rows.map((row) => [row.id.toString(), row.spaceId.toString()]),
    );

    for (const bridgeId of activeBridgeIds) {
      if (this.unsubscribers.has(bridgeId)) continue;
      const unsub = subscribeBridge(bridgeId, (event) => {
        this.onBridgeEvent(event);
      });
      this.unsubscribers.set(bridgeId, unsub);
    }
  }

  private static emitToRecipients(
    bridgeId: string,
    eventName: GatewayBridgeEventName,
    data: unknown,
  ) {
    const spaceId = this.spaceIdByBridge.get(bridgeId);
    if (!spaceId) return;

    fireAndForget(() =>
      emitEvent({ event: eventName, space_id: spaceId, data }),
    );

    for (const userId of this.outsidersByBridge.get(bridgeId) ?? [])
      fireAndForget(() =>
        emitEvent({ event: eventName, user_id: userId, data }),
      );
  }

  private static onBridgeEvent(event: BridgeEvent) {
    if (!this.spaceIdByBridge.has(event.bridgeId)) return;

    switch (event.type) {
      case "CHAT":
        this.emitToRecipients(event.bridgeId, "BridgeChat", {
          ...gatewayBase(event),
          content: event.data.content,
          avatarUrl: event.data.avatarUrl,
        } satisfies GatewayBridgeChatPayload);
        return;
      case "JOIN":
      case "LEAVE":
        this.emitToRecipients(
          event.bridgeId,
          GATEWAY_EVENT_BY_TYPE[event.type],
          gatewayBase(event) satisfies GatewayBridgePlayerPayload,
        );
        return;
      case "VOICE_JOIN":
      case "VOICE_LEAVE":
        this.emitToRecipients(
          event.bridgeId,
          GATEWAY_EVENT_BY_TYPE[event.type],
          {
            ...gatewayBase(event),
            channelId: event.data.channelId,
            channelName: event.data.channelName,
            room: event.data.room,
          } satisfies GatewayBridgeVoicePayload,
        );
        return;
      case "GAME_EVENT":
        this.emitToRecipients(event.bridgeId, "BridgeGameEvent", {
          ...gatewayBase(event),
          kind: event.data.kind,
          content: event.data.message,
          advancement: event.data.advancement,
          prison: event.data.prison,
        } satisfies GatewayBridgeGameEventPayload);
        return;
      case "PRESENCE":
        this.emitToRecipients(event.bridgeId, "BridgePresence", {
          bridgeId: event.data.bridgeId,
          players: event.data.players ?? [],
        } satisfies GatewayBridgePresencePayload);
        return;
      case "SERVER_STATUS":
        this.emitToRecipients(event.bridgeId, "BridgeServerStatus", event.data);
        return;
      case "LINK_RESULT":
        return;
    }
  }
}

export const AppBridgePeer = {
  start: () => LocalBridgePeer.start(),
  stop: () => {
    LocalBridgePeer.stop();
  },
  addOutsider: remoteVoid(
    "bridge",
    "bridge.addOutsider",
    (bridgeId: string, userId: string) => {
      LocalBridgePeer.addOutsider(bridgeId, userId);
    },
  ),
  emitBridgeServersUpdate: remoteVoid(
    "bridge",
    "bridge.emitBridgeServersUpdate",
    (...args: Parameters<typeof LocalBridgePeer.emitBridgeServersUpdate>) => {
      LocalBridgePeer.emitBridgeServersUpdate(...args);
    },
  ),
  emitBridgeUpdate: remoteVoid(
    "bridge",
    "bridge.emitBridgeUpdate",
    (...args: Parameters<typeof LocalBridgePeer.emitBridgeUpdate>) => {
      LocalBridgePeer.emitBridgeUpdate(...args);
    },
  ),
  reloadBridges: remoteVoid("bridge", "bridge.reloadBridges", () =>
    LocalBridgePeer.reloadBridges(),
  ),
  removeOutsider: remoteVoid(
    "bridge",
    "bridge.removeOutsider",
    (bridgeId: string, userId: string) => {
      LocalBridgePeer.removeOutsider(bridgeId, userId);
    },
  ),
};
