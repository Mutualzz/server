import ThemesController from "@mutualzz/rest/controllers/themes.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/library", createLimiter(60_000, 60), ThemesController.library);
router.get("/:themeId", createLimiter(60_000, 60), ThemesController.get);
router.post(
  "/:themeId/remix",
  createLimiter(60_000, 20),
  ThemesController.remix,
);

export default router;
