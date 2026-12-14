import StaffChildSafetyController from "@mutualzz/rest/controllers/staffChildSafety.controller.ts";
import StaffLinkSignalsController from "@mutualzz/rest/controllers/staffLinkSignals.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), StaffChildSafetyController.list);
router.get(
  "/link-signals",
  createLimiter(60_000, 60),
  StaffLinkSignalsController.list,
);
router.get(
  "/link-signals/:type/:subjectId",
  createLimiter(60_000, 60),
  StaffLinkSignalsController.get,
);
router.put(
  "/link-signals/:type/:subjectId/review",
  createLimiter(60_000, 30),
  StaffLinkSignalsController.review,
);
router.get(
  "/:incidentId",
  createLimiter(60_000, 60),
  StaffChildSafetyController.get,
);
router.put(
  "/:incidentId/legal-hold",
  createLimiter(60_000, 20),
  StaffChildSafetyController.setLegalHold,
);
router.post(
  "/:incidentId/retry",
  createLimiter(60_000, 20),
  StaffChildSafetyController.retry,
);

export default router;
