import { startCacheSync, stopCacheSync } from "@mutualzz/cache";
import { closeDatabase, startDatabase } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import {
  ensureEventStream,
  hostsService,
  RabbitMQ,
  redis,
  Snowflake,
  SERVICE_NAMES,
  type ServiceName,
  settleBackgroundTasks,
  startProcessHeartbeat,
  startServiceCalls,
  stopProcessHeartbeat,
  stopServiceCalls,
  withTimeout,
} from "@mutualzz/util";

const logger = new Logger({
  tag: "Bundle",
});

interface RunningService {
  start: () => Promise<unknown>;
  stop: () => unknown;
}

const SHUTDOWN_TIMEOUT_MS = 9_000;
const SNOWFLAKE_COUNTER_KEY = "snowflake:processCounter";
const SNOWFLAKE_PROCESS_NUMBERS = 1024;
const BACKGROUND_TASK_WAIT_MS = 1_500;
const REALTIME_STOP_WAIT_MS = 2_000;

const running = new Map<ServiceName, RunningService>();
let shuttingDown = false;

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled rejection", reason);
});

const stopService = async (name: ServiceName) => {
  try {
    await running.get(name)?.stop();
  } catch (error) {
    logger.error(`Failed to stop ${name}`, error);
  }
};

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.warn(`Shutting down due to ${signal}`);
  setTimeout(() => {
    logger.error("Shutdown took too long, exiting");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  await stopProcessHeartbeat().catch((error) => {
    logger.warn("Failed to clear heartbeat", error);
  });
  await Promise.all([
    stopService("rest"),
    stopService("cdn"),
    stopService("bot"),
    stopService("scanner"),
  ]);
  await withTimeout(settleBackgroundTasks(), BACKGROUND_TASK_WAIT_MS).catch(
    () => {
      logger.warn("Some background tasks did not finish");
    },
  );
  await withTimeout(
    Promise.all([stopService("gateway"), stopService("bridge")]),
    REALTIME_STOP_WAIT_MS,
  ).catch(() => {
    logger.warn("Realtime did not stop in time");
  });

  await Promise.allSettled([RabbitMQ.close(), closeDatabase()]);
  stopServiceCalls();
  stopCacheSync();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function loadRest(): Promise<RunningService> {
  const REST = await import("@mutualzz/rest");
  await import("../bot/bridge/DiscordRemote");
  const { startGameCatalogSyncSchedule } =
    await import("../util/GameCatalogSync.ts");
  const { startPendingProfileAssetSweep } =
    await import("../util/profileAssetPending.ts");
  const { startUnusedCosmeticAssetSweep } =
    await import("../util/cosmeticAssets.ts");
  const server = new REST.Server();

  return {
    start: async () => {
      await server.start();
      startGameCatalogSyncSchedule();
      startPendingProfileAssetSweep();
      startUnusedCosmeticAssetSweep();
    },
    stop: () => server.stop(),
  };
}

async function loadGateway(): Promise<RunningService> {
  const Gateway = await import("@mutualzz/gateway");
  const gateway = new Gateway.Server();

  return { start: () => gateway.start(), stop: () => gateway.stop() };
}

async function loadBridge(): Promise<RunningService> {
  const { AppBridgePeer, MinecraftBridgeServer } =
    await import("@mutualzz/minecraft");
  const minecraftBridge = new MinecraftBridgeServer();

  return {
    start: async () => {
      await minecraftBridge.start();
      await AppBridgePeer.start();
    },
    stop: async () => {
      AppBridgePeer.stop();
      await minecraftBridge.stop();
    },
  };
}

async function loadCdn(): Promise<RunningService> {
  const CDN = await import("@mutualzz/cdn");
  const server = new CDN.Server();

  return { start: () => server.start(), stop: () => server.stop() };
}

async function loadBot(): Promise<RunningService> {
  await import("../bot/bridge/DiscordRemote");
  const { BotClient } = await import("../bot/Client");
  const client = new BotClient();

  return { start: () => client.login(), stop: () => client.destroy() };
}

async function loadScanner(): Promise<RunningService> {
  const { startSweeper } = await import("@mutualzz/gateway/util/Sweeper");
  const { startNsfwDetector, stopNsfwDetector } =
    await import("../util/nsfwScan/detector.ts");
  const { NSFW_SCAN_SWEEP_EVERY_MS, processNsfwScans } =
    await import("../util/nsfwScan/scans.ts");
  const { SAFETY_PURGE_SWEEP_EVERY_MS, purgeExpiredSafetyFiles } =
    await import("../util/nsfwScan/review.ts");
  const { alertScannerDown } = await import("../util/nsfwScan/notices.ts");
  await import("../util/nsfwScan/uploadCheck.ts");
  let sweeper: NodeJS.Timeout | null = null;
  let purgeSweeper: NodeJS.Timeout | null = null;

  return {
    start: async () => {
      await startNsfwDetector().catch((error: unknown) => {
        logger.error("NSFW detector unavailable, scans will wait", error);
        alertScannerDown(`detector did not start: ${String(error)}`);
      });
      sweeper = startSweeper(
        "NsfwScanSweeper",
        NSFW_SCAN_SWEEP_EVERY_MS,
        processNsfwScans,
      );
      purgeSweeper = startSweeper(
        "SafetyFilePurgeSweeper",
        SAFETY_PURGE_SWEEP_EVERY_MS,
        purgeExpiredSafetyFiles,
      );
    },
    stop: async () => {
      if (sweeper) clearInterval(sweeper);
      if (purgeSweeper) clearInterval(purgeSweeper);
      await stopNsfwDetector();
    },
  };
}

const loaders = {
  rest: loadRest,
  gateway: loadGateway,
  bridge: loadBridge,
  cdn: loadCdn,
  bot: loadBot,
  scanner: loadScanner,
};

async function main() {
  const names = SERVICE_NAMES.filter(hostsService);
  logger.info(`Starting ${names.join(", ")}`);

  await startDatabase();
  Snowflake.setProcessNumber(
    (await redis.incr(SNOWFLAKE_COUNTER_KEY)) % SNOWFLAKE_PROCESS_NUMBERS,
  );
  await Promise.all([startCacheSync(), startServiceCalls()]);

  const needsEvents = names.some((name) => name !== "cdn");
  const listensToEvents =
    hostsService("gateway") || hostsService("bridge") || hostsService("bot");

  for (const name of names) running.set(name, await loaders[name]());

  await Promise.all([
    needsEvents &&
      RabbitMQ.init().then(async () => {
        if (listensToEvents) await ensureEventStream();
      }),
    ...[...running.values()].map((service) => service.start()),
  ]);

  startProcessHeartbeat(names);
}

main().catch((error) => {
  logger.error("Error starting server", error);
  process.exit(1);
});
