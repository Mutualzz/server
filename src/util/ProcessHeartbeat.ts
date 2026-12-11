import { Logger } from "@mutualzz/logger";
import { redis } from "./Redis";
import { PROCESS_ID, SERVICE_NAMES, type ServiceName } from "./Services";

const logger = new Logger({ tag: "Heartbeat" });

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TTL_MS = 15_000;

const aliveKey = (service: ServiceName) => `health:processes:${service}`;
const detailKey = (service: ServiceName, processId: string) =>
  `health:process:${service}:${processId}`;

type DetailProvider = () => Record<string, number>;

export interface ServiceProcessCounts {
  alive: number;
  expected: number;
  clients?: number;
}

const detailProviders = new Map<ServiceName, DetailProvider>();
let beatingServices: ServiceName[] = [];
let heartbeatTimer: NodeJS.Timeout | null = null;

export const setHeartbeatDetails = (
  service: ServiceName,
  provider: DetailProvider,
) => {
  detailProviders.set(service, provider);
};

const beat = async () => {
  const now = Date.now();
  const pipeline = redis.pipeline();

  for (const service of beatingServices) {
    pipeline.zadd(aliveKey(service), now, PROCESS_ID);
    const details = detailProviders.get(service)?.();
    if (details)
      pipeline.set(
        detailKey(service, PROCESS_ID),
        JSON.stringify(details),
        "PX",
        HEARTBEAT_TTL_MS,
      );
  }

  await pipeline.exec();
};

const beatSafely = () =>
  beat().catch((error) => {
    logger.warn("Heartbeat failed", error);
  });

export const startProcessHeartbeat = (services: ServiceName[]) => {
  beatingServices = services;
  void beatSafely();
  heartbeatTimer = setInterval(beatSafely, HEARTBEAT_INTERVAL_MS);
};

export const stopProcessHeartbeat = async () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;

  const pipeline = redis.pipeline();
  for (const service of beatingServices) {
    pipeline.zrem(aliveKey(service), PROCESS_ID);
    pipeline.del(detailKey(service, PROCESS_ID));
  }
  beatingServices = [];
  await pipeline.exec();
};

const expectedProcesses = (service: ServiceName) => {
  if (service !== "gateway") return 1;
  const replicas = Number(process.env.GATEWAY_REPLICAS);
  return Number.isInteger(replicas) && replicas > 0 ? replicas : 1;
};

export const readProcessCounts = async () => {
  const oldestAlive = Date.now() - HEARTBEAT_TTL_MS;
  const counts = {} as Record<ServiceName, ServiceProcessCounts>;

  for (const service of SERVICE_NAMES) {
    await redis.zremrangebyscore(aliveKey(service), "-inf", oldestAlive);
    const processIds = await redis.zrange(aliveKey(service), 0, -1);
    const entry: ServiceProcessCounts = {
      alive: processIds.length,
      expected: expectedProcesses(service),
    };

    if (service === "gateway" && processIds.length > 0) {
      const details = await redis.mget(
        processIds.map((processId) => detailKey(service, processId)),
      );
      entry.clients = details.reduce((total, raw) => {
        if (!raw) return total;
        const parsed = JSON.parse(raw) as { clients?: number };
        return total + (parsed.clients ?? 0);
      }, 0);
    }

    counts[service] = entry;
  }

  return counts;
};
