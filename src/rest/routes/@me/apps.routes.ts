import MeAppsController from "@mutualzz/rest/controllers/@me/apps.controller";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), MeAppsController.list);
router.put("/:applicationId", createLimiter(60_000, 20), MeAppsController.add);
router.delete(
  "/:applicationId",
  createLimiter(60_000, 30),
  MeAppsController.remove,
);

export default router;
