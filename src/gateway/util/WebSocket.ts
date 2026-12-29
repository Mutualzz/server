import type WS from "ws";
import type { Codec } from "./Codec";
import type { Compressor } from "./Compressor";
import type { Compression, Encoding } from "./Negotation";
import type { RateLimitBucket } from "./RateLimit";

export interface MemberListWindow {
  key: string;
  channelId: string;
  parentId: string | null;
  channelSignature: string;
  parentSignature: string | null;
}

export interface BotSession {
  flags: bigint;
}

export interface WebSocket extends WS {
  version: number;
  userId?: string;
  sessionId: string;
  sessionReleased?: boolean;
  token?: string;
  ipAddress?: string;
  userAgent?: string;
  heartbeatTimeout?: NodeJS.Timeout;
  readyTimeout?: NodeJS.Timeout;
  isAlive?: boolean;
  missedPings?: number;
  sequence: number;
  events: Record<string, undefined | (() => unknown)>;

  encoding?: Encoding;
  compress?: Compression;

  codec?: Codec;
  compressor?: Compressor;

  rateLimits: Map<string, RateLimitBucket>;
  memberListWindows?: Map<string, MemberListWindow>;
  presences?: Map<string, Set<string>>;
  presenceSubs?: Set<string>;
  userSubscriptions?: Record<string, () => unknown>;
  spaceChannels?: Map<string, Set<string>>;
  hiddenChannels?: Map<string, Set<string>>;
  restSessionId?: string;
  bot?: BotSession;
}
