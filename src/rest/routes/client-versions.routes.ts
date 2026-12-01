import ClientVersionsController from "@mutualzz/rest/controllers/clientVersions.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), ClientVersionsController.get);

export default router;
