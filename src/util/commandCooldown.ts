import {
  type APIApplicationCommand,
  COMMAND_COOLDOWN_ERROR_PATH,
  HttpException,
  HttpStatusCode,
  type Snowflake,
} from "@mutualzz/types";
import { redis } from "./Redis";

export const reserveCommandCooldown = async (
  { id, cooldown }: Pick<APIApplicationCommand, "id" | "cooldown">,
  placeId: Snowflake,
  userId: Snowflake,
) => {
  if (cooldown === 0) return null;

  const key = `commandCooldown:${placeId}:${id}:${userId}`;
  if (await redis.set(key, "1", "EX", cooldown, "NX"))
    return async () => {
      await redis.del(key);
    };

  const seconds = Math.max(1, Math.ceil((await redis.pttl(key)) / 1000));
  throw new HttpException(
    HttpStatusCode.RateLimit,
    `You can use this command again in ${seconds} seconds.`,
    [{ path: COMMAND_COOLDOWN_ERROR_PATH, message: seconds.toString() }],
  );
};
