import { createRouter } from "@mutualzz/util";
import SpacesController from "../controllers/spaces.controller";

const router = createRouter();

router.get("/:spaceId/icons/:icon", SpacesController.getIcon);
router.get("/:spaceId/banners/:asset", SpacesController.getBanner);
router.get(
  "/:spaceId/invite-backgrounds/:asset",
  SpacesController.getInviteBackground,
);

export default router;
