import { pool } from "@mutualzz/database";
import { HttpStatusCode } from "@mutualzz/types";
import type { Request, Response } from "express";
import { redis } from "@mutualzz/util/Redis";
import { logger } from "../Logger";
import {
  liveHealth,
  readProcessCounts,
  runHealthChecks,
  withTimeout,
} from "@mutualzz/util";

const NO_CACHE = { "Cache-Control": "no-cache, no-store, must-revalidate" };

export default class HealthController {
  static live(_: Request, res: Response) {
    res.set(NO_CACHE).status(HttpStatusCode.Success).json(liveHealth());
  }

  static async ready(_: Request, res: Response) {
    const { healthy, failures, body } = await runHealthChecks({
      database: () => pool.query("SELECT 1"),
      redis: () => redis.ping(),
    });

    if (!healthy)
      logger.error(
        `Health check failed: ${Object.keys(failures).join(", ")}`,
        failures,
      );

    res
      .set(NO_CACHE)
      .status(
        healthy ? HttpStatusCode.Success : HttpStatusCode.ServiceUnavailable,
      )
      .json(body);
  }

  static async processes(_: Request, res: Response) {
    res.set(NO_CACHE);

    try {
      const services = await withTimeout(readProcessCounts(), 2000);
      const healthy = Object.values(services).every(
        (service) => service.alive >= service.expected,
      );

      res
        .status(
          healthy ? HttpStatusCode.Success : HttpStatusCode.ServiceUnavailable,
        )
        .json({ status: healthy ? "ok" : "fail", services });
    } catch (error) {
      logger.error("Process health check failed", error);
      res
        .status(HttpStatusCode.ServiceUnavailable)
        .json({ status: "fail", services: null });
    }
  }
}
