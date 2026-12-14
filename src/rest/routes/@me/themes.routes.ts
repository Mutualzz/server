import MeThemesController from "@mutualzz/rest/controllers/@me/themes.controller.ts";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import { scanUploads, upload } from "@mutualzz/rest";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/saved", createLimiter(60_000, 60), MeThemesController.saved);
router.put(
  "/saved/:themeId",
  createLimiter(60_000, 30),
  MeThemesController.save,
);
router.delete(
  "/saved/:themeId",
  createLimiter(60_000, 30),
  MeThemesController.unsave,
);
router.post("/", createLimiter(60_000, 30), MeThemesController.create);
router.put(
  "/:themeId/publish",
  createLimiter(60_000, 20),
  MeThemesController.publish,
);
router.delete(
  "/:themeId/publish",
  createLimiter(60_000, 20),
  MeThemesController.unpublish,
);
router.post(
  "/background-preview",
  createLimiter(60_000, 10),
  upload.single("backgroundImage"),
  scanUploads,
  nsfwUploadCheck("theme_background"),
  MeThemesController.previewBackground,
);
router.patch("/:themeId", createLimiter(60_000, 30), MeThemesController.update);
router.put(
  "/:themeId/background",
  createLimiter(60_000, 20),
  upload.single("backgroundImage"),
  scanUploads,
  nsfwUploadCheck("theme_background", "themeId"),
  MeThemesController.putBackground,
);
router.delete(
  "/:themeId/background",
  createLimiter(60_000, 20),
  MeThemesController.deleteBackground,
);
router.delete(
  "/:themeId",
  createLimiter(60_000, 20),
  MeThemesController.delete,
);

export default router;
