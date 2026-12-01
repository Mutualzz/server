import type { RESTSession } from "@mutualzz/types";
import {
  base64UrlDecode,
  base64UrlEncode,
  emitEvent,
  fireAndForget,
  redis,
  Snowflake,
} from "@mutualzz/util";
import crypto from "crypto";
import { LRUCache } from "lru-cache";

export const sessionLRU = new LRUCache<string, RESTSession>({
  max: 1000,
  ttl: 5 * 60 * 1000, // 5 minutes
});

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const MAX_USER_SESSIONS = 25;

export const generateSessionToken = (userId: string) => {
  userId = userId.toString();

  const timestamp = Snowflake.generate();
  const base64UrlId = base64UrlEncode(userId);
  const base64Timestamp = base64UrlEncode(timestamp);

  const data = `${base64UrlId}.${base64Timestamp}`;
  const signature = base64UrlEncode(
    crypto
      .createHmac("sha256", process.env.SECRET as string)
      .update(data)
      .digest(),
  );

  return `${data}.${signature}`;
};

export const createSession = async (
  token: string,
  userId: string | bigint,
  sessionId: string,
) => {
  userId = userId.toString();

  const sessionData = {
    sessionId,
    userId,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };

  await redis.set(
    `rest:sessions:${token}`,
    JSON.stringify(sessionData),
    "EX",
    SESSION_TTL_SECONDS,
  );
  await redis.sadd(`users:${userId}:sessions`, token);

  sessionLRU.set(token, sessionData);

  await enforceSessionCap(userId, token);

  return sessionData;
};

const cleanupExpiredSessionTokens = async (
  userId: string,
  tokens: string[],
) => {
  if (tokens.length === 0) return tokens;

  const pipeline = redis.multi();
  for (const token of tokens) {
    pipeline.exists(`rest:sessions:${token}`);
  }

  const rawResults = await pipeline.exec();
  if (!rawResults) return tokens;

  const valid: string[] = [];
  const expired: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const [err, exists] = rawResults[i];
    if (!err && exists) valid.push(tokens[i]);
    else expired.push(tokens[i]);
  }

  if (expired.length > 0) {
    await redis.srem(`users:${userId}:sessions`, ...expired);
    for (const token of expired) sessionLRU.delete(token);
  }

  return valid;
};

export const enforceSessionCap = async (
  userId: string,
  keepToken?: string,
) => {
  userId = userId.toString();

  let sessions = await listSessions(userId);
  while (sessions.length > MAX_USER_SESSIONS) {
    const oldest = [...sessions]
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      .find((session) => session.token && session.token !== keepToken);

    if (!oldest?.token) break;

    await revokeSession(oldest.token);
    sessions = sessions.filter((session) => session.token !== oldest.token);
  }
};

export const revokeOtherSessions = async (
  userId: string,
  keepToken: string,
) => {
  userId = userId.toString();
  keepToken = keepToken.toString();

  const sessions = await listSessions(userId);
  let revoked = 0;

  for (const session of sessions) {
    if (!session.token || session.token === keepToken) continue;
    const removed = await revokeSession(session.token);
    if (removed) revoked++;
  }

  return revoked;
};

export const verifySessionToken = async (token: string) => {
  const [base64UserId, base64Timestamp, signature] = token.split(".");

  if (!base64UserId || !base64Timestamp || !signature) return null;

  const data = `${base64UserId}.${base64Timestamp}`;
  const expectedSignature = base64UrlEncode(
    crypto
      .createHmac("sha256", process.env.SECRET as string)
      .update(data)
      .digest(),
  );
  if (expectedSignature !== signature) return null;

  let session = sessionLRU.get(token);

  if (session) {
    const stillValid = await redis.exists(`rest:sessions:${token}`);
    if (!stillValid) {
      sessionLRU.delete(token);
      const userId = base64UrlDecode(base64UserId);
      await redis.srem(`users:${userId}:sessions`, token);
      return null;
    }
  } else {
    const raw = await redis.get(`rest:sessions:${token}`);
    if (!raw) {
      const userId = base64UrlDecode(base64UserId);
      await redis.srem(`users:${userId}:sessions`, token);
      return null;
    }

    session = JSON.parse(raw);
    if (!session) return null;

    sessionLRU.set(token, session);
  }

  if (!session) return null;

  const now = Date.now();
  if (!session.lastUsedAt || now - session.lastUsedAt > 300000) {
    session.lastUsedAt = now;
    // Reset the TTL on each touch so active sessions stay alive
    // indefinitely, while abandoned ones age out after SESSION_TTL_SECONDS.
    await redis.set(
      `rest:sessions:${token}`,
      JSON.stringify(session),
      "EX",
      SESSION_TTL_SECONDS,
    );
  }

  return session;
};

export const revokeSession = async (token: string, closeSockets = true) => {
  const raw = await redis.get(`rest:sessions:${token}`);
  if (!raw) return false;

  const { userId, sessionId } = JSON.parse(raw) as RESTSession;

  await redis.del(`rest:sessions:${token}`);
  await redis.srem(`users:${userId}:sessions`, token);

  sessionLRU.delete(token);

  if (closeSockets && sessionId)
    fireAndForget(
      () =>
        emitEvent({
          event: "UserForceLogout",
          user_id: userId,
          data: { sessionIds: [sessionId] },
        }),
      { label: "event:UserForceLogout (revokeSession)" },
    );

  return true;
};

export const revokeAllSessions = async (userId: string) => {
  const tokens = await redis.smembers(`users:${userId}:sessions`);
  if (tokens.length === 0) return false;

  for (const token of tokens) {
    await redis.del(`rest:sessions:${token}`);
    sessionLRU.delete(token);
  }

  await redis.del(`users:${userId}:sessions`);

  return true;
};

export const listSessions = async (userId: string) => {
  userId = userId.toString();
  const rawTokens = await redis.smembers(`users:${userId}:sessions`);
  if (rawTokens.length === 0) return [];

  const tokens = await cleanupExpiredSessionTokens(userId, rawTokens);
  if (tokens.length === 0) return [];

  const keys = tokens.map((token) => `rest:sessions:${token}`);

  const pipeline = redis.multi();
  for (const key of keys) {
    pipeline.get(key);
  }

  const rawResults = await pipeline.exec();
  if (!rawResults || !Array.isArray(rawResults)) return [];

  const sessions: RESTSession[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const result = rawResults[i];
    const [err, raw] = result;
    if (err || !raw) continue;

    sessions.push({
      ...JSON.parse(raw as string),
      token: tokens[i],
    });
  }

  return sessions;
};
