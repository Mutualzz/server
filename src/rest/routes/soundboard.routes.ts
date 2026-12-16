import { createLimiter, createRouter } from "@mutualzz/util";
import SoundboardController from "@mutualzz/rest/controllers/soundboard.controller.ts";

const router = createRouter();

router.get("/sounds", createLimiter(10_000, 20), SoundboardController.list);
router.get("/top", createLimiter(10_000, 20), SoundboardController.top);

export default router;
