import { JSONReplacer, redis } from "@mutualzz/util";
import { type CacheName, caches, type CacheValue } from "./bundle";
import {
  announceCacheClear,
  cacheClearCount,
  clearLocalCache,
  groupOf,
  isGroupedCache,
  isLocalOnlyCache,
} from "./sync";

const groupKey = (type: CacheName, id: string | bigint) =>
  `cacheGroup:${type}:${groupOf(id)}`;

const ttlSeconds = (type: CacheName) => {
  const ttlMs = caches[type]?.ttl;
  return ttlMs && ttlMs > 0 ? Math.floor(ttlMs / 1000) : null;
};

const readGrouped = async (type: CacheName, id: string | bigint) => {
  const raw = await redis.hget(groupKey(type, id), cacheKeyPrefix(type, id));
  if (!raw) return null;

  const separator = raw.indexOf(":");
  if (Number(raw.slice(0, separator)) <= Date.now()) return null;
  return raw.slice(separator + 1);
};

const writeGrouped = async (
  type: CacheName,
  id: string | bigint,
  body: string,
) => {
  const key = groupKey(type, id);
  const seconds = ttlSeconds(type) ?? 60;

  const pipeline = redis.pipeline();
  pipeline.hset(
    key,
    cacheKeyPrefix(type, id),
    `${Date.now() + seconds * 1000}:${body}`,
  );
  pipeline.expire(key, seconds);
  await pipeline.exec();
};

export const getCache = async <T extends CacheName>(
  type: T,
  id: string | bigint,
): Promise<CacheValue<T> | null> => {
  const cacheKey = cacheKeyPrefix(type, id);
  const value = caches[type]?.get(cacheKey);
  if (value !== undefined) return value;

  if (!redis || isLocalOnlyCache(type)) return null;
  try {
    const clearsBefore = cacheClearCount(type);
    const raw = isGroupedCache(type)
      ? await readGrouped(type, id)
      : await redis.get(cacheKey);
    if (!raw) return null;

    const parsed = JSON.parse(raw, JSONReplacer) as unknown;
    if (cacheClearCount(type) === clearsBefore)
      caches[type]?.set(cacheKey, parsed as any);
    return parsed as CacheValue<T>;
  } catch {
    return null;
  }
};

export const cacheKeyPrefix = (type: CacheName, id: string | bigint) => {
  return `${type}:${id}`;
};

export const setCache = async <T extends CacheName>(
  type: T,
  id: string | bigint,
  value: CacheValue<T>,
  redisOpts: { withEx?: boolean } = { withEx: true },
) => {
  try {
    const cacheKey = cacheKeyPrefix(type, id);
    caches[type]?.set(cacheKey, value as any);
    if (!redis || isLocalOnlyCache(type)) return;

    const body = JSON.stringify(value, JSONReplacer);
    const seconds = ttlSeconds(type);

    if (isGroupedCache(type)) await writeGrouped(type, id, body);
    else if (redisOpts.withEx && seconds)
      await redis.set(cacheKey, body, "EX", seconds);
    else await redis.set(cacheKey, body);

    announceCacheClear({ type, id: id.toString(), scope: "key" });
  } catch {
    // ignore
  }
};

export const deleteCache = async (type: CacheName, id: string | bigint) => {
  const clear = { type, id: id.toString(), scope: "key" as const };
  clearLocalCache(clear);

  try {
    if (isGroupedCache(type))
      await redis.hdel(groupKey(type, id), cacheKeyPrefix(type, id));
    else await redis.del(cacheKeyPrefix(type, id));
  } catch {
    // ignore
  }

  clearLocalCache(clear);
  announceCacheClear(clear);
};

export const invalidateCache = async (type: CacheName, id: string | bigint) => {
  if (!isGroupedCache(type)) return deleteCache(type, id);

  const clear = { type, id: id.toString(), scope: "group" as const };
  clearLocalCache(clear);

  try {
    await redis.del(groupKey(type, id));
  } catch {
    // ignore
  }

  clearLocalCache(clear);
  announceCacheClear(clear);
};
