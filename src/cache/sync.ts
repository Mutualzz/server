import { Logger } from "@mutualzz/logger";
import { PROCESS_ID, redis } from "@mutualzz/util";
import type Redis from "ioredis";
import { type CacheName, caches } from "./bundle";

const logger = new Logger({ tag: "CacheSync" });

const CLEAR_CHANNEL = "cache:clear";

const GROUPED_CACHES: ReadonlySet<CacheName> = new Set<CacheName>([
  "channelOverwrites",
  "invites",
  "memberRoles",
  "messages",
  "postComments",
  "posts",
  "spaceMembers",
]);

const LOCAL_ONLY_CACHES: ReadonlySet<CacheName> = new Set<CacheName>([
  "appIcon",
  "avatar",
  "badge",
  "channelIcon",
  "defaultAvatar",
  "expressions",
  "externalImage",
  "profileImage",
  "roleIcon",
  "spaceIcon",
  "themeBackground",
]);

export interface CacheClear {
  type: CacheName;
  id: string;
  scope: "key" | "group";
}

interface CacheClearMessage {
  origin: string;
  clears: CacheClear[];
}

const clearCounts = new Map<CacheName, number>();
let pendingClears: CacheClear[] = [];
let subscriber: Redis | null = null;

export const isGroupedCache = (type: CacheName) => GROUPED_CACHES.has(type);

export const isLocalOnlyCache = (type: CacheName) =>
  LOCAL_ONLY_CACHES.has(type);

export const groupOf = (id: string | bigint) =>
  /^[^:-]+/.exec(id.toString())?.[0] ?? id.toString();

export const cacheClearCount = (type: CacheName) => clearCounts.get(type) ?? 0;

export const clearLocalCache = ({ type, id, scope }: CacheClear) => {
  clearCounts.set(type, cacheClearCount(type) + 1);

  const cache = caches[type];
  if (!cache) return;

  if (scope === "key") {
    cache.delete(`${type}:${id}`);
    return;
  }

  const prefix = `${type}:${groupOf(id)}`;
  for (const key of [...cache.keys()])
    if (
      key === prefix ||
      key.startsWith(`${prefix}:`) ||
      key.startsWith(`${prefix}-`)
    )
      cache.delete(key);
};

const clearEverythingShared = () => {
  for (const type of Object.keys(caches) as CacheName[]) {
    if (isLocalOnlyCache(type)) continue;
    clearCounts.set(type, cacheClearCount(type) + 1);
    caches[type]?.clear();
  }
};

const publishClears = () => {
  const message: CacheClearMessage = {
    origin: PROCESS_ID,
    clears: pendingClears,
  };
  pendingClears = [];

  redis
    .publish(CLEAR_CHANNEL, JSON.stringify(message))
    .catch((error: unknown) => {
      logger.error(`Failed to publish cache clears: ${error}`);
    });
};

export const announceCacheClear = (clear: CacheClear) => {
  if (pendingClears.length === 0) setImmediate(publishClears);
  pendingClears.push(clear);
};

const onClearMessage = (raw: string) => {
  try {
    const { origin, clears } = JSON.parse(raw) as CacheClearMessage;
    if (origin === PROCESS_ID) return;
    for (const clear of clears) clearLocalCache(clear);
  } catch (error) {
    logger.error(`Ignored unreadable cache clear: ${error}`);
  }
};

export const startCacheSync = async () => {
  if (subscriber) return;

  subscriber = redis.duplicate();
  let hasConnected = false;

  subscriber.on("error", (error) => {
    logger.error("Cache sync error", error);
  });
  subscriber.on("ready", () => {
    if (hasConnected) clearEverythingShared();
    hasConnected = true;
  });
  subscriber.on("message", (_channel, raw) => {
    onClearMessage(raw);
  });

  await subscriber.subscribe(CLEAR_CHANNEL);
};

export const stopCacheSync = () => {
  subscriber?.disconnect();
  subscriber = null;
};
