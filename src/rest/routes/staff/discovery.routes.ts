import StaffDiscoveryController from "@mutualzz/rest/controllers/staffDiscovery.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), StaffDiscoveryController.list);
router.post(
  "/:applicationId/approve",
  createLimiter(60_000, 30),
  StaffDiscoveryController.approve,
);
router.post(
  "/:applicationId/reject",
  createLimiter(60_000, 30),
  StaffDiscoveryController.reject,
);
router.post(
  "/:applicationId/delist",
  createLimiter(60_000, 30),
  StaffDiscoveryController.delist,
);

export default router;
