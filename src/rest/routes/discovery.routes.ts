import DiscoveryController from "@mutualzz/rest/controllers/discovery.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get(
  "/spaces",
  createLimiter(60_000, 60),
  DiscoveryController.listSpaces,
);

export default router;
