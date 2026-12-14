import StaffSafetyReviewController from "@mutualzz/rest/controllers/staffSafetyReview.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), StaffSafetyReviewController.list);
router.get(
  "/:scanId/media",
  createLimiter(60_000, 240),
  StaffSafetyReviewController.media,
);
router.post(
  "/:scanId/clear",
  createLimiter(60_000, 60),
  StaffSafetyReviewController.clear,
);
router.post(
  "/:scanId/confirm",
  createLimiter(60_000, 60),
  StaffSafetyReviewController.confirm,
);

export default router;
