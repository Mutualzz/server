import {
  type APIChannel,
  HttpException,
  HttpStatusCode,
  type Snowflake,
} from "@mutualzz/types";
import { redis } from "../Redis.ts";
import { requireChannelPermissions } from "../permissions/channel.ts";

const slowmodeKey = (channelId: Snowflake, userId: Snowflake) =>
  `slowmode:${channelId}:${userId}`;

const throwSlowmodeActive = (remainingMilliseconds: number): never => {
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil(remainingMilliseconds / 1000),
  );

  throw new HttpException(
    HttpStatusCode.RateLimit,
    `Slowmode is on. You can send another message in ${retryAfterSeconds} seconds.`,
    [{ path: "retryAfter", message: retryAfterSeconds.toString() }],
  );
};

export async function isSlowmodeActiveFor(
  channel: APIChannel,
  userId: Snowflake,
) {
  if (!channel.spaceId || !channel.rateLimitPerUser) return false;

  try {
    await requireChannelPermissions({
      channelId: channel.id,
      userId,
      needed: ["BypassSlowmode"],
    });
    return false;
  } catch {
    return true;
  }
}

export async function assertSlowmodeReady(
  channelId: Snowflake,
  userId: Snowflake,
) {
  const remainingMilliseconds = await redis.pttl(
    slowmodeKey(channelId, userId),
  );
  if (remainingMilliseconds > 0) throwSlowmodeActive(remainingMilliseconds);
}

export async function reserveSlowmodeSlot(
  channelId: Snowflake,
  userId: Snowflake,
  seconds: number,
) {
  const key = slowmodeKey(channelId, userId);
  const reserved = await redis.set(key, "1", "EX", seconds, "NX");
  if (reserved) return;

  throwSlowmodeActive(await redis.pttl(key));
}
