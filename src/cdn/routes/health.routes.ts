import { HttpStatusCode } from "@mutualzz/types";
import { createRouter, liveHealth } from "@mutualzz/util";
import type { Response } from "express";

const router = createRouter();

const sendLive = (_: unknown, res: Response) => {
  res
    .set("Cache-Control", "no-cache, no-store, must-revalidate")
    .status(HttpStatusCode.Success)
    .json({ ...liveHealth(), checks: {} });
};

router.get("/", sendLive);
router.get("/live", sendLive);
router.get("/ready", sendLive);

export default router;
