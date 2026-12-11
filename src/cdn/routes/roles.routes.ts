import RolesController from "../controllers/roles.controller.ts";
import { createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/:roleId/icons/:icon", RolesController.getIcon);

export default router;
