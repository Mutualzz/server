import { Logger } from "@mutualzz/logger";
import { redis } from "@mutualzz/util/Redis.ts";
import { PROCESS_ID } from "@mutualzz/util/Services.ts";

const claimSweep = async (tag: string, intervalMs: number) =>
  (await redis
    .set(`sweeper:lock:${tag}`, PROCESS_ID, "PX", intervalMs, "NX")
    .catch(() => null)) === "OK";

export const startSweeper = (
  tag: string,
  intervalMs: number,
  run: () => Promise<number>,
) => {
  const logger = new Logger({ tag });
  let running = false;

  return setInterval(() => {
    if (running) return;
    running = true;

    claimSweep(tag, intervalMs)
      .then(async (claimed) => {
        if (!claimed) return;
        const processedCount = await run();
        if (processedCount > 0) logger.debug(`Processed ${processedCount}`);
      })
      .catch((error) => logger.warn("Sweep failed", error))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
};
