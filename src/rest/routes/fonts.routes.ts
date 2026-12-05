import FontsController from "@mutualzz/rest/controllers/fonts.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/library", createLimiter(60_000, 60), FontsController.library);

export default router;
