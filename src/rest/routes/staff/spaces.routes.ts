import StaffSpacesController from "@mutualzz/rest/controllers/staffSpaces.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.put(
  "/:spaceId/nsfw",
  createLimiter(60_000, 30),
  StaffSpacesController.setNsfw,
);

export default router;
