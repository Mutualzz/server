import { createRouter } from "@mutualzz/util";
import HealthController from "../controllers/health.controller";

const router = createRouter();

router.get("/", HealthController.ready);
router.get("/live", HealthController.live);
router.get("/ready", HealthController.ready);
router.get("/processes", HealthController.processes);

export default router;
