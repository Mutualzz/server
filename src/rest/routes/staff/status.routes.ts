import StaffStatusController from "@mutualzz/rest/controllers/staffStatus.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.post(
  "/maintenance",
  createLimiter(60_000, 20),
  StaffStatusController.startMaintenance,
);
router.delete(
  "/maintenance",
  createLimiter(60_000, 20),
  StaffStatusController.endMaintenance,
);
router.post(
  "/incidents",
  createLimiter(60_000, 20),
  StaffStatusController.createIncident,
);
router.post(
  "/incidents/:incidentId/updates",
  createLimiter(60_000, 30),
  StaffStatusController.addIncidentUpdate,
);
router.delete(
  "/incidents/:incidentId",
  createLimiter(60_000, 20),
  StaffStatusController.deleteIncident,
);

export default router;
