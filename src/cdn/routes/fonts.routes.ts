import FontsController from "../controllers/fonts.controller";
import { createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/:fontId", FontsController.get);

export default router;
