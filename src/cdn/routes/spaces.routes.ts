import { createRouter } from "@mutualzz/util";
import SpacesController from "../controllers/spaces.controller";

const router = createRouter();

router.get("/:spaceId/icons/:icon", SpacesController.getIcon);
router.get("/:spaceId/banners/:asset", SpacesController.getBanner);
router.get(
  "/:spaceId/invite-backgrounds/:asset",
  SpacesController.getInviteBackground,
);
router.get("/:spaceId/guide-banners/:asset", SpacesController.getGuideBanner);
router.get(
  "/:spaceId/guide-resources/:asset",
  SpacesController.getGuideResource,
);
router.get("/:spaceId/event-covers/:asset", SpacesController.getEventCover);

export default router;
