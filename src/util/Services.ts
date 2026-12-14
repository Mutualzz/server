import { Logger } from "@mutualzz/logger";
import { randomUUID } from "crypto";
import type Redis from "ioredis";
import { JSONReplacer } from "./JSON";
import { redis } from "./Redis";

const logger = new Logger({ tag: "Services" });

export const SERVICE_NAMES = [
  "rest",
  "gateway",
  "bridge",
  "cdn",
  "bot",
  "scanner",
] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

const SERVICE_ALIASES: Record<string, ServiceName[]> = {
  realtime: ["gateway", "bridge"],
};

type RemoteFunction = (...args: any[]) => unknown;

interface RemoteRequest {
  id: string;
  replyTo: string;
  name: string;
  args: unknown[];
  undefinedArgs: number[];
}

interface RemoteReply {
  id: string;
  value?: unknown;
  error?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const CALL_TIMEOUT_MS = 10_000;
const CLAIM_TTL_SECONDS = 60;

export const PROCESS_ID = randomUUID();

const requestChannel = (service: ServiceName) => `services:call:${service}`;
const processChannel = (processId: string) =>
  `services:call:process:${processId}`;
const replyChannel = `services:reply:${PROCESS_ID}`;

const parseServices = (): ReadonlySet<ServiceName> => {
  const requested = (process.env.SERVICES ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
    .flatMap((name) => SERVICE_ALIASES[name] ?? [name]);
  if (requested.length === 0) return new Set(SERVICE_NAMES);

  const unknown = requested.filter(
    (name) => !SERVICE_NAMES.includes(name as ServiceName),
  );
  if (unknown.length > 0)
    throw new Error(
      `Unknown SERVICES: ${unknown.join(", ")} (expected ${SERVICE_NAMES.join(", ")} or realtime)`,
    );

  return new Set(requested as ServiceName[]);
};

const services = parseServices();
const remoteFunctions = new Map<string, RemoteFunction>();
const pendingCalls = new Map<string, PendingCall>();
let subscriber: Redis | null = null;

export const hostsService = (service: ServiceName) => services.has(service);

export const isSplitProcess = () => services.size < SERVICE_NAMES.length;

const settle = ({ id, value, error }: RemoteReply) => {
  const pending = pendingCalls.get(id);
  if (!pending) return;

  clearTimeout(pending.timer);
  pendingCalls.delete(id);
  if (error === undefined) pending.resolve(value);
  else pending.reject(new Error(error));
};

const claimCall = async (id: string) =>
  (await redis.set(
    `services:claim:${id}`,
    PROCESS_ID,
    "EX",
    CLAIM_TTL_SECONDS,
    "NX",
  )) === "OK";

const answer = async (
  { id, replyTo, name, args, undefinedArgs }: RemoteRequest,
  needsClaim: boolean,
) => {
  if (needsClaim && !(await claimCall(id))) return;

  let reply: RemoteReply;
  try {
    const implementation = remoteFunctions.get(name);
    if (!implementation) throw new Error(`Unknown remote function ${name}`);
    const restored = args.map((arg, index) =>
      undefinedArgs.includes(index) ? undefined : arg,
    );
    reply = { id, value: await implementation(...restored) };
  } catch (error) {
    reply = {
      id,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  await redis.publish(replyTo, JSON.stringify(reply, JSONReplacer));
};

const call = async (
  channel: string,
  name: string,
  args: unknown[],
  timeoutMs = CALL_TIMEOUT_MS,
) => {
  const id = randomUUID();
  const request: RemoteRequest = {
    id,
    replyTo: replyChannel,
    name,
    args,
    undefinedArgs: args.flatMap((arg, index) =>
      arg === undefined ? [index] : [],
    ),
  };

  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      settle({ id, error: `${channel} did not answer ${name}` });
    }, timeoutMs);
    pendingCalls.set(id, { resolve, reject, timer });
  });
  result.catch(() => null);

  try {
    const receivers = await redis.publish(
      channel,
      JSON.stringify(request, JSONReplacer),
    );
    if (receivers === 0) settle({ id, error: `${channel} has no listener` });
  } catch (error) {
    settle({ id, error: String(error) });
  }

  return result;
};

export function remote<Args extends unknown[], Result>(
  service: ServiceName,
  name: string,
  implementation: (...args: Args) => Result | Promise<Result>,
  options: { fallback?: (...args: Args) => Result; timeoutMs?: number } = {},
): (...args: Args) => Promise<Result> {
  const { fallback, timeoutMs } = options;
  remoteFunctions.set(name, implementation as RemoteFunction);

  return async (...args: Args) => {
    if (hostsService(service)) return implementation(...args);

    try {
      return (await call(
        requestChannel(service),
        name,
        args,
        timeoutMs,
      )) as Result;
    } catch (error) {
      if (!fallback) throw error;
      logger.warn(`Using the fallback for ${name}: ${error}`);
      return fallback(...args);
    }
  };
}

export function remoteVoid<Args extends unknown[]>(
  service: ServiceName,
  name: string,
  implementation: (...args: Args) => unknown,
): (...args: Args) => Promise<void> {
  return remote<Args, void>(
    service,
    name,
    async (...args) => {
      await implementation(...args);
    },
    { fallback: () => undefined },
  );
}

export function processCall<Args extends unknown[], Result>(
  name: string,
  implementation: (...args: Args) => Result | Promise<Result>,
): (processId: string, ...args: Args) => Promise<Result> {
  remoteFunctions.set(name, implementation as RemoteFunction);

  return async (processId: string, ...args: Args) => {
    if (processId === PROCESS_ID) return implementation(...args);
    return (await call(processChannel(processId), name, args)) as Result;
  };
}

export const startServiceCalls = async () => {
  if (subscriber || !isSplitProcess()) return;

  subscriber = redis.duplicate();
  subscriber.on("error", (error) => {
    logger.error("Service call subscriber error", error);
  });
  subscriber.on("message", (channel, raw) => {
    try {
      if (channel === replyChannel) settle(JSON.parse(raw) as RemoteReply);
      else
        answer(
          JSON.parse(raw) as RemoteRequest,
          channel !== processChannel(PROCESS_ID),
        ).catch((error: unknown) => {
          logger.error(`Failed to answer a service call: ${error}`);
        });
    } catch (error) {
      logger.error(`Ignored unreadable service call: ${error}`);
    }
  });

  await subscriber.subscribe(
    replyChannel,
    processChannel(PROCESS_ID),
    ...[...services].map(requestChannel),
  );
};

export const stopServiceCalls = () => {
  subscriber?.disconnect();
  subscriber = null;
};
