import CosmeticsController from "../controllers/cosmetics.controller";
import { createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/:assetId", CosmeticsController.getAsset);

export default router;
