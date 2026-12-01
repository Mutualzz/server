import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { redis } from "@mutualzz/util";
import crypto from "crypto";

const WINDOW_SECONDS = 15 * 60;
const KNOWN_ADDRESS_SECONDS = 30 * 24 * 60 * 60;
const MAX_FAILURES_PER_ADDRESS = 10;
const MAX_FAILURES_PER_ACCOUNT = 50;

const hashAddress = (userId: string, address: string) =>
  crypto
    .createHmac("sha256", process.env.SECRET as string)
    .update(`${userId}:${address}`)
    .digest("hex");

const loginKeys = (userId: string, address: string) => {
  const addressHash = hashAddress(userId, address);
  return {
    account: `login:failures:${userId}`,
    address: `login:failures:${userId}:${addressHash}`,
    known: `login:known:${userId}:${addressHash}`,
  };
};

const countAttempt = async (key: string) => {
  const attempts = await redis.incr(key);
  if (attempts === 1) await redis.expire(key, WINDOW_SECONDS);
  return attempts;
};

const tooManyAttempts = () =>
  new HttpException(
    HttpStatusCode.RateLimit,
    "Too many login attempts, try again later",
    [
      {
        path: "password",
        message: "Too many login attempts, try again later",
      },
    ],
  );

export const startLoginAttempt = async (userId: string, address: string) => {
  const keys = loginKeys(userId, address);

  if ((await countAttempt(keys.address)) > MAX_FAILURES_PER_ADDRESS)
    throw tooManyAttempts();

  if (await redis.exists(keys.known)) return;

  if ((await countAttempt(keys.account)) > MAX_FAILURES_PER_ACCOUNT)
    throw tooManyAttempts();
};

export const finishLoginAttempt = async (userId: string, address: string) => {
  const keys = loginKeys(userId, address);
  const wasKnown = await redis.exists(keys.known);

  await redis.del(keys.address);
  await redis.set(keys.known, "1", "EX", KNOWN_ADDRESS_SECONDS);

  if (!wasKnown && Number((await redis.get(keys.account)) ?? 0) > 0)
    await redis.decr(keys.account);
};
