import { BitField, spaceFlags, userFlags } from "@mutualzz/bitfield";
import { getChannel, getSpace } from "./Helpers";
import { redis } from "./Redis";

const DEFAULT_DAILY_LIMIT_BYTES = 5 * 1024 * 1024 * 1024;
const COUNTER_TTL_SECONDS = 48 * 60 * 60;
const EXEMPT_USER_FLAGS = ["Staff", "Founder", "Developer"] as const;

export const dailyUploadLimitBytes = () => {
  const configured = Number(process.env.UPLOAD_DAILY_LIMIT_BYTES);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_DAILY_LIMIT_BYTES;
};

export const uploadDay = (now = new Date()) => now.toISOString().slice(0, 10);

export const nextUploadReset = (now = new Date()) =>
  new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );

const counterKey = (userId: string, day: string) =>
  `uploads:bytes:${userId}:${day}`;

export const hasExemptUserFlag = (flags: bigint | string) => {
  const userFlagSet = BitField.fromString(userFlags, flags.toString());
  return EXEMPT_USER_FLAGS.some((flag) => userFlagSet.has(flag));
};

export const isPartneredChannel = async (channelId: string | undefined) => {
  if (!channelId) return false;
  const channel = await getChannel(channelId).catch(() => null);
  if (!channel?.spaceId) return false;
  const space = await getSpace(String(channel.spaceId)).catch(() => null);
  if (!space) return false;
  return BitField.fromString(spaceFlags, String(space.flags ?? 0)).has(
    "Partnered",
  );
};

export interface UploadReservation {
  userId: string;
  day: string;
  bytes: number;
}

export const reserveUpload = async (
  userId: string,
  bytes: number,
): Promise<UploadReservation | null> => {
  const day = uploadDay();
  const key = counterKey(userId, day);
  const [[, total]] = (await redis
    .multi()
    .incrby(key, bytes)
    .expire(key, COUNTER_TTL_SECONDS)
    .exec()) as [[Error | null, number], [Error | null, number]];

  if (total > dailyUploadLimitBytes()) {
    await redis.decrby(key, bytes);
    return null;
  }

  return { userId, day, bytes };
};

export const isOverUploadLimit = async (userId: string) =>
  Number((await redis.get(counterKey(userId, uploadDay()))) ?? 0) >=
  dailyUploadLimitBytes();

export const recordUpload = async (userId: string, bytes: number) => {
  if (bytes <= 0) return;
  const key = counterKey(userId, uploadDay());
  await redis
    .multi()
    .incrby(key, bytes)
    .expire(key, COUNTER_TTL_SECONDS)
    .exec();
};

export const settleUpload = async (
  reservation: UploadReservation,
  storedBytes: number,
) => {
  const unused = reservation.bytes - Math.max(0, storedBytes);
  if (unused <= 0) return;
  await redis.decrby(counterKey(reservation.userId, reservation.day), unused);
};

export const getUploadQuota = async (userId: string, exempt: boolean) => {
  const used = Number((await redis.get(counterKey(userId, uploadDay()))) ?? 0);
  const limit = dailyUploadLimitBytes();
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    resetsAt: nextUploadReset().toISOString(),
    exempt,
  };
};
