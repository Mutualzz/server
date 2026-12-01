import InvitesController from "@mutualzz/rest/controllers/invites.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/:code", createLimiter(60_000, 120), InvitesController.getFromCode);
router.put("/:code/friend", InvitesController.acceptFriend);

export default router;
