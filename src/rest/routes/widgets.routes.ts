import WidgetsController from "@mutualzz/rest/controllers/widgets.controller";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.post("/token", createLimiter(60_000, 30), WidgetsController.createToken);
router.get("/up-next", createLimiter(60_000, 120), WidgetsController.upNext);
router.get("/inbox", createLimiter(60_000, 120), WidgetsController.inbox);
router.get("/chats", createLimiter(60_000, 120), WidgetsController.chats);
router.get(
  "/spaces/:spaceId",
  createLimiter(60_000, 120),
  WidgetsController.space,
);
router.post("/ack", createLimiter(60_000, 60), WidgetsController.ack);

export default router;
