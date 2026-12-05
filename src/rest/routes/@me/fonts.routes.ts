import MeFontsController from "@mutualzz/rest/controllers/@me/fonts.controller.ts";
import { scanUploads, upload } from "@mutualzz/rest";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), MeFontsController.list);
router.post(
  "/",
  createLimiter(60_000, 10),
  upload.single("file"),
  scanUploads,
  MeFontsController.upload,
);
router.patch("/:fontId", createLimiter(60_000, 30), MeFontsController.rename);
router.delete("/:fontId", createLimiter(60_000, 20), MeFontsController.delete);
router.put(
  "/:fontId/publish",
  createLimiter(60_000, 10),
  MeFontsController.publish,
);
router.delete(
  "/:fontId/publish",
  createLimiter(60_000, 10),
  MeFontsController.unpublish,
);
router.put("/saved/:fontId", createLimiter(60_000, 30), MeFontsController.save);
router.delete(
  "/saved/:fontId",
  createLimiter(60_000, 30),
  MeFontsController.unsave,
);

export default router;
