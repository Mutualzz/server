import MeCosmeticsController from "@mutualzz/rest/controllers/@me/cosmetics.controller.ts";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import { scanUploads, upload } from "@mutualzz/rest";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), MeCosmeticsController.list);
router.post("/", createLimiter(60_000, 30), MeCosmeticsController.create);
router.post(
  "/assets",
  createLimiter(60_000, 20),
  upload.single("file"),
  scanUploads,
  nsfwUploadCheck("cosmetic_asset"),
  MeCosmeticsController.uploadAsset,
);
router.put("/equipped", createLimiter(60_000, 30), MeCosmeticsController.equip);
router.put(
  "/equipped/spaces/:spaceId",
  createLimiter(60_000, 30),
  MeCosmeticsController.equipSpace,
);
router.put(
  "/saved/:cosmeticId",
  createLimiter(60_000, 30),
  MeCosmeticsController.save,
);
router.delete(
  "/saved/:cosmeticId",
  createLimiter(60_000, 30),
  MeCosmeticsController.unsave,
);
router.put(
  "/:cosmeticId/publish",
  createLimiter(60_000, 20),
  MeCosmeticsController.publish,
);
router.delete(
  "/:cosmeticId/publish",
  createLimiter(60_000, 20),
  MeCosmeticsController.unpublish,
);
router.patch(
  "/:cosmeticId",
  createLimiter(60_000, 30),
  MeCosmeticsController.update,
);
router.delete(
  "/:cosmeticId",
  createLimiter(60_000, 20),
  MeCosmeticsController.delete,
);

export default router;
