import LinksController from "@mutualzz/rest/controllers/links.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.post("/resolve", createLimiter(60_000, 120), LinksController.resolve);

export default router;
