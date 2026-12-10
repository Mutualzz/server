import CosmeticsController from "@mutualzz/rest/controllers/cosmetics.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 120), CosmeticsController.batch);
router.get("/library", createLimiter(60_000, 60), CosmeticsController.library);
router.post(
  "/:cosmeticId/remix",
  createLimiter(60_000, 20),
  CosmeticsController.remix,
);

export default router;
