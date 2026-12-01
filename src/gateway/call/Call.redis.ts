import { type APICall, type Snowflake } from "@mutualzz/types";
import { redis } from "@mutualzz/util";
import { randomUUID } from "crypto";
import { setTimeout as delay } from "timers/promises";

const CALL_TTL_SECONDS = 24 * 60 * 60;
const CALL_CANCEL_INTENT_TTL_SECONDS = 60;
const CALL_ACTIVE_SET = "call:active";
const CALL_SWEEP_LOCK_KEY = "call:sweeper:lock";
const CALL_SWEEP_LOCK_TTL_MS = 15_000;
const CALL_SWEEP_EVERY_MS = 5_000;
const CALL_LOCK_TTL_MS = 5_000;
const CALL_LOCK_WAIT_MS = 8_000;
const CALL_LOCK_RETRY_MS = 25;
const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function callKey(callId: Snowflake) {
  return `call:${callId}`;
}

function channelCallKey(channelId: Snowflake) {
  return `call:channel:${channelId}`;
}

function lockKey(callId: Snowflake) {
  return `call:lock:${callId}`;
}

function cancelIntentKey(channelId: Snowflake) {
  return `call:cancel-intent:${channelId}`;
}

export class CallRedis {
  static readonly SWEEP_EVERY_MS = CALL_SWEEP_EVERY_MS;
  static readonly SWEEP_LOCK_KEY = CALL_SWEEP_LOCK_KEY;
  static readonly SWEEP_LOCK_TTL_MS = CALL_SWEEP_LOCK_TTL_MS;

  static async get(callId: Snowflake): Promise<APICall | null> {
    const raw = await redis.get(callKey(callId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as APICall;
    } catch {
      return null;
    }
  }

  static async getByChannel(channelId: Snowflake): Promise<APICall | null> {
    const callId = await redis.get(channelCallKey(channelId));
    if (!callId) return null;
    const call = await this.get(callId);
    if (!call) {
      await redis
        .multi()
        .del(channelCallKey(channelId))
        .srem(CALL_ACTIVE_SET, callId)
        .exec();
      return null;
    }
    return call;
  }

  static async listActiveCallIds(): Promise<Snowflake[]> {
    return (await redis.smembers(CALL_ACTIVE_SET));
  }

  static async dropActive(callId: Snowflake) {
    await redis.srem(CALL_ACTIVE_SET, callId);
  }

  static async listCallsForChannels(
    channelIds: Snowflake[],
  ): Promise<APICall[]> {
    const calls: APICall[] = [];
    for (const channelId of channelIds) {
      const call = await this.getByChannel(channelId);
      if (call) calls.push(call);
    }
    return calls;
  }

  static async create(call: APICall): Promise<boolean> {
    const set = await redis.set(
      channelCallKey(call.channelId),
      call.id,
      "EX",
      CALL_TTL_SECONDS,
      "NX",
    );
    if (set !== "OK") return false;

    await redis
      .multi()
      .set(callKey(call.id), JSON.stringify(call), "EX", CALL_TTL_SECONDS)
      .sadd(CALL_ACTIVE_SET, call.id)
      .exec();

    return true;
  }

  static async save(call: APICall) {
    const currentId = await redis.get(channelCallKey(call.channelId));
    if (String(currentId) !== String(call.id)) return false;

    await redis
      .multi()
      .set(callKey(call.id), JSON.stringify(call), "EX", CALL_TTL_SECONDS)
      .expire(channelCallKey(call.channelId), CALL_TTL_SECONDS)
      .sadd(CALL_ACTIVE_SET, call.id)
      .exec();
    return true;
  }

  static async delete(call: APICall) {
    await redis
      .multi()
      .del(callKey(call.id))
      .del(channelCallKey(call.channelId))
      .srem(CALL_ACTIVE_SET, call.id)
      .exec();
  }

  static async acquireSweepLock(instanceId: string) {
    const result = await redis.set(
      CALL_SWEEP_LOCK_KEY,
      instanceId,
      "PX",
      CALL_SWEEP_LOCK_TTL_MS,
      "NX",
    );
    return result === "OK";
  }

  static async withLock<Result>(
    callId: Snowflake,
    task: () => Promise<Result>,
  ): Promise<Result> {
    const key = lockKey(callId);
    const token = randomUUID();
    const deadline = Date.now() + CALL_LOCK_WAIT_MS;

    while (
      (await redis.set(key, token, "PX", CALL_LOCK_TTL_MS, "NX")) !== "OK"
    ) {
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for the lock of call ${callId}`);
      await delay(CALL_LOCK_RETRY_MS);
    }

    try {
      return await task();
    } finally {
      await redis.eval(RELEASE_LOCK_SCRIPT, 1, key, token);
    }
  }

  static async setCancelIntent(channelId: Snowflake, userId: Snowflake) {
    await redis.set(
      cancelIntentKey(channelId),
      String(userId),
      "EX",
      CALL_CANCEL_INTENT_TTL_SECONDS,
    );
  }

  static async consumeCancelIntent(
    channelId: Snowflake,
  ): Promise<string | null> {
    const key = cancelIntentKey(channelId);
    const userId = await redis.get(key);
    if (!userId) return null;
    await redis.del(key);
    return String(userId);
  }

  static async clearCancelIntent(channelId: Snowflake) {
    await redis.del(cancelIntentKey(channelId));
  }
}
