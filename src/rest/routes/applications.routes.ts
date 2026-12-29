import ApplicationsController from "@mutualzz/rest/controllers/applications.controller.ts";
import SpaceBotsController from "@mutualzz/rest/controllers/spaces/bots.controller.ts";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import { scanUploads, upload } from "@mutualzz/rest";
import { createLimiter, createRouter } from "@mutualzz/util";
import actAsBotMiddleware from "../middlewares/actAsBot.middleware";
import ProfileController from "../controllers/@me/profile.controller";
import MeController from "../controllers/@me/index.controller";
import ApplicationCommandsController from "../controllers/applicationCommands.controller";

const router = createRouter();

// "/@me" must come before "/:applicationId"
router.get("/@me", createLimiter(60_000, 30), ApplicationsController.listMine);
router.post("/", createLimiter(60_000, 10), ApplicationsController.create);
router.get(
  "/:applicationId",
  createLimiter(60_000, 120),
  ApplicationsController.get,
);
router.patch(
  "/:applicationId",
  createLimiter(60_000, 30),
  ApplicationsController.update,
);
router.put(
  "/:applicationId/icon",
  createLimiter(60_000, 20),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("application_icon", "applicationId"),
  ApplicationsController.putIcon,
);
router.delete(
  "/:applicationId/icon",
  createLimiter(60_000, 20),
  ApplicationsController.deleteIcon,
);
router.get(
  "/:applicationId/install",
  createLimiter(60_000, 60),
  SpaceBotsController.getInstall,
);
router.post(
  "/:applicationId/bot",
  createLimiter(60_000, 10),
  ApplicationsController.createBot,
);
router.post(
  "/:applicationId/bot/token",
  createLimiter(60_000, 10),
  ApplicationsController.resetBotToken,
);
router.get(
  "/:applicationId/commands",
  createLimiter(60_000, 60),
  ApplicationCommandsController.list,
);
router.put(
  "/:applicationId/commands",
  createLimiter(60_000, 10),
  ApplicationCommandsController.replace,
);
router.get(
  "/:applicationId/spaces/:spaceId/commands",
  createLimiter(60_000, 60),
  ApplicationCommandsController.list,
);
router.put(
  "/:applicationId/spaces/:spaceId/commands",
  createLimiter(60_000, 30),
  ApplicationCommandsController.replace,
);
router.get(
  "/:applicationId/bot",
  createLimiter(60_000, 60),
  ApplicationsController.getBot,
);
router.patch(
  "/:applicationId/bot",
  createLimiter(60_000, 30),
  ApplicationsController.updateBot,
);
router.get(
  "/:applicationId/bot/user",
  createLimiter(60_000, 60),
  actAsBotMiddleware,
  MeController.getSelf,
);
router.patch(
  "/:applicationId/bot/user",
  createLimiter(60_000, 5),
  actAsBotMiddleware,
  upload.single("avatar"),
  scanUploads,
  nsfwUploadCheck("user_avatar"),
  MeController.update,
);
router.get(
  "/:applicationId/bot/profile",
  createLimiter(60_000, 60),
  actAsBotMiddleware,
  ProfileController.getMe,
);
router.put(
  "/:applicationId/bot/profile",
  createLimiter(60_000, 20),
  actAsBotMiddleware,
  ProfileController.update,
);
router.post(
  "/:applicationId/bot/profile/assets",
  createLimiter(60_000, 20),
  actAsBotMiddleware,
  upload.single("file"),
  scanUploads,
  nsfwUploadCheck("profile_asset"),
  ProfileController.uploadAsset,
);
router.delete(
  "/:applicationId",
  createLimiter(60_000, 20),
  ApplicationsController.delete,
);

export default router;
