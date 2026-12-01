import { redis } from "../../util/Redis";
import { logger } from "../Logger";
import type { WebSocket } from "./WebSocket";

const TTL_SECONDS = 30 * 24 * 60 * 60;
const SAVE_DELAY_MS = 100;

const pendingSaves = new Map<string, NodeJS.Timeout>();

const storeKey = (sessionId: string) => `gateway:hiddenChannels:${sessionId}`;

export function saveHiddenChannels(socket: WebSocket) {
  const { sessionId } = socket;
  if (!sessionId || pendingSaves.has(sessionId)) return;

  const timer = setTimeout(() => {
    pendingSaves.delete(sessionId);
    const entries = [...(socket.hiddenChannels ?? [])]
      .filter(([, channelIds]) => channelIds.size > 0)
      .map(([spaceId, channelIds]) => [spaceId, [...channelIds]]);

    redis
      .set(storeKey(sessionId), JSON.stringify(entries), "EX", TTL_SECONDS)
      .catch((error: unknown) => {
        logger.error(`Failed to save hidden channels of ${sessionId}:`, error);
      });
  }, SAVE_DELAY_MS);
  timer.unref();
  pendingSaves.set(sessionId, timer);
}

export async function readHiddenChannels(sessionId: string) {
  const raw = await redis.get(storeKey(sessionId));
  if (!raw) return null;

  const entries = JSON.parse(raw) as [string, string[]][];
  return new Map(
    entries.map(([spaceId, channelIds]) => [spaceId, new Set(channelIds)]),
  );
}

export async function clearHiddenChannels(sessionId: string) {
  clearTimeout(pendingSaves.get(sessionId));
  pendingSaves.delete(sessionId);
  await redis.del(storeKey(sessionId));
}
