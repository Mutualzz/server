import { PROCESS_ID, redis } from "@mutualzz/util";

const OWNER_TTL_SECONDS = 24 * 60 * 60;

const ownerKey = (sessionId: string) => `gateway:session:owner:${sessionId}`;

export const getSessionOwner = (sessionId: string) =>
  redis.get(ownerKey(sessionId)).catch(() => null);

export const markSessionOwnedHere = async (sessionId: string) => {
  await redis
    .set(ownerKey(sessionId), PROCESS_ID, "EX", OWNER_TTL_SECONDS)
    .catch(() => null);
};

export const isSessionOwnedHere = async (sessionId: string) => {
  const owner = await getSessionOwner(sessionId);
  return !owner || owner === PROCESS_ID;
};

export const forgetSessionOwner = async (sessionId: string) => {
  if ((await getSessionOwner(sessionId)) === PROCESS_ID)
    await redis.del(ownerKey(sessionId)).catch(() => null);
};
