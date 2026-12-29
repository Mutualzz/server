import { scanUploads, upload } from "@mutualzz/rest";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import SpaceBotsController from "@mutualzz/rest/controllers/spaces/bots.controller.ts";
import SpaceBridgeController from "@mutualzz/rest/controllers/spaces/bridge.controller.ts";
import SpaceBridgeInventoriesController from "@mutualzz/rest/controllers/spaces/bridgeInventories.controller.ts";
import SpaceBridgeModerationController from "@mutualzz/rest/controllers/spaces/bridgeModeration.controller.ts";
import InvitesController from "@mutualzz/rest/controllers/invites.controller.ts";
import MessagesController from "@mutualzz/rest/controllers/messages.controller.ts";
import SpacesController from "@mutualzz/rest/controllers/spaces/index.controller.ts";
import SpaceNotificationSettingsController from "@mutualzz/rest/controllers/spaces/notificationSettings.controller.ts";
import SpaceChannelFollowsController from "@mutualzz/rest/controllers/spaces/channelFollows.controller.ts";
import SpaceOnboardingController from "@mutualzz/rest/controllers/spaces/onboarding.controller.ts";
import SpaceRulesController from "@mutualzz/rest/controllers/spaces/rules.controller.ts";
import SpaceGuideController, {
  SPACE_GUIDE_RESOURCE_IMAGE_FIELDS,
} from "@mutualzz/rest/controllers/spaces/guide.controller.ts";
import MembersController from "@mutualzz/rest/controllers/spaces/members.controller.ts";
import SpaceProfileController from "@mutualzz/rest/controllers/@me/spaceProfile.controller.ts";
import RolesController from "@mutualzz/rest/controllers/spaces/roles.controllers.ts";
import SpaceThemesController from "@mutualzz/rest/controllers/spaces/themes.controller.ts";
import SpaceDiscoveryController from "@mutualzz/rest/controllers/spaces/discovery.controller.ts";
import SpaceAuditLogController from "@mutualzz/rest/controllers/spaces/auditLog.controller.ts";
import SpaceInsightsController from "@mutualzz/rest/controllers/spaces/insights.controller.ts";
import SpaceEventsController from "@mutualzz/rest/controllers/spaces/events.controller.ts";
import SpaceAutoModController from "@mutualzz/rest/controllers/spaces/automod.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.post(
  "/",
  createLimiter(60_000, 5),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("space_icon"),
  SpacesController.create,
);
router.patch(
  "/:spaceId",
  createLimiter(60_000, 10),
  upload.fields([
    { name: "icon", maxCount: 1 },
    { name: "banner", maxCount: 1 },
    { name: "inviteBackground", maxCount: 1 },
    { name: "guideBanner", maxCount: 1 },
  ]),
  scanUploads,
  nsfwUploadCheck(
    {
      icon: "space_icon",
      banner: "space_banner",
      inviteBackground: "space_invite_background",
      guideBanner: "space_guide_banner",
    },
    "spaceId",
  ),
  SpacesController.update,
);
router.delete("/:spaceId", createLimiter(60_000, 10), SpacesController.delete);

router.get("/", createLimiter(60_000, 60), SpacesController.getAll);
router.get("/bulk", createLimiter(60_000, 30), SpacesController.getBulk);
router.get("/:spaceId", createLimiter(60_000, 60), SpacesController.getOne);

router.post(
  "/:spaceId/bots",
  createLimiter(60_000, 10),
  SpaceBotsController.add,
);
router.get(
  "/:spaceId/bots/:applicationId/commands",
  createLimiter(60_000, 60),
  SpaceBotsController.getCommands,
);
router.put(
  "/:spaceId/bots/:applicationId/permissions",
  createLimiter(60_000, 60),
  SpaceBotsController.updateCommandPermissions,
);
router.put(
  "/:spaceId/bots/:applicationId/commands/:commandId/permissions",
  createLimiter(60_000, 120),
  SpaceBotsController.updateCommandPermissions,
);

router.get(
  "/:spaceId/messages/search",
  createLimiter(60_000, 30),
  MessagesController.searchSpace,
);

router.get(
  "/:spaceId/discovery",
  createLimiter(60_000, 60),
  SpaceDiscoveryController.get,
);
router.post(
  "/:spaceId/discovery",
  createLimiter(60_000, 5),
  SpaceDiscoveryController.apply,
);
router.delete(
  "/:spaceId/discovery",
  createLimiter(60_000, 10),
  SpaceDiscoveryController.withdraw,
);

router.get(
  "/:spaceId/audit-log",
  createLimiter(60_000, 30),
  SpaceAuditLogController.getAll,
);

router.get(
  "/:spaceId/insights",
  createLimiter(60_000, 30),
  SpaceInsightsController.get,
);

router.get(
  "/:spaceId/notification-settings",
  createLimiter(60_000, 60),
  SpaceNotificationSettingsController.get,
);
router.patch(
  "/:spaceId/notification-settings",
  createLimiter(60_000, 30),
  SpaceNotificationSettingsController.patch,
);

router.get(
  "/:spaceId/members/@me/channel-follows",
  createLimiter(60_000, 60),
  SpaceChannelFollowsController.get,
);
router.patch(
  "/:spaceId/members/@me/channel-follows",
  createLimiter(60_000, 60),
  SpaceChannelFollowsController.patch,
);

router.get(
  "/:spaceId/onboarding",
  createLimiter(60_000, 60),
  SpaceOnboardingController.get,
);
router.put(
  "/:spaceId/onboarding",
  createLimiter(60_000, 20),
  SpaceOnboardingController.put,
);
router.put(
  "/:spaceId/members/@me/onboarding",
  createLimiter(60_000, 60),
  SpaceOnboardingController.putMe,
);
router.get(
  "/:spaceId/guide",
  createLimiter(60_000, 60),
  SpaceGuideController.get,
);
router.put(
  "/:spaceId/guide",
  createLimiter(60_000, 20),
  upload.fields(
    SPACE_GUIDE_RESOURCE_IMAGE_FIELDS.map((name) => ({ name, maxCount: 1 })),
  ),
  scanUploads,
  nsfwUploadCheck("space_guide_resource", "spaceId"),
  SpaceGuideController.put,
);
router.put(
  "/:spaceId/members/@me/guide/todos/:todoId",
  createLimiter(60_000, 60),
  SpaceGuideController.completeTodo,
);
router.get(
  "/:spaceId/events",
  createLimiter(60_000, 60),
  SpaceEventsController.getAll,
);
router.post(
  "/:spaceId/events",
  createLimiter(60_000, 10),
  upload.single("image"),
  scanUploads,
  nsfwUploadCheck("space_event_cover", "spaceId"),
  SpaceEventsController.create,
);
router.get(
  "/:spaceId/events/:eventId",
  createLimiter(60_000, 60),
  SpaceEventsController.getOne,
);
router.patch(
  "/:spaceId/events/:eventId",
  createLimiter(60_000, 30),
  upload.single("image"),
  scanUploads,
  nsfwUploadCheck("space_event_cover", "spaceId"),
  SpaceEventsController.update,
);
router.delete(
  "/:spaceId/events/:eventId",
  createLimiter(60_000, 30),
  SpaceEventsController.delete,
);
router.get(
  "/:spaceId/events/:eventId/interested",
  createLimiter(60_000, 30),
  SpaceEventsController.getInterested,
);
router.put(
  "/:spaceId/events/:eventId/interested/@me",
  createLimiter(60_000, 30),
  SpaceEventsController.addInterest,
);
router.delete(
  "/:spaceId/events/:eventId/interested/@me",
  createLimiter(60_000, 30),
  SpaceEventsController.removeInterest,
);
router.get(
  "/:spaceId/automod/rules",
  createLimiter(60_000, 60),
  SpaceAutoModController.getAll,
);
router.post(
  "/:spaceId/automod/rules",
  createLimiter(60_000, 10),
  SpaceAutoModController.create,
);
router.patch(
  "/:spaceId/automod/rules/:ruleId",
  createLimiter(60_000, 30),
  SpaceAutoModController.update,
);
router.delete(
  "/:spaceId/automod/rules/:ruleId",
  createLimiter(60_000, 30),
  SpaceAutoModController.delete,
);
router.get(
  "/:spaceId/rules",
  createLimiter(60_000, 60),
  SpaceRulesController.get,
);
router.put(
  "/:spaceId/rules",
  createLimiter(60_000, 20),
  SpaceRulesController.put,
);
router.put(
  "/:spaceId/members/@me/screening",
  createLimiter(60_000, 20),
  SpaceRulesController.accept,
);

// Invites
router.get(
  "/:spaceId/invites",
  createLimiter(60_000, 30),
  InvitesController.get,
);
router.get(
  "/:spaceId/invites/:code",
  createLimiter(60_000, 30),
  InvitesController.getOne,
);
router.post(
  "/:spaceId/invites",
  createLimiter(60_000, 10),
  InvitesController.create,
);
router.patch(
  "/:spaceId/invites/:code",
  createLimiter(60_000, 10),
  InvitesController.update,
);
router.delete(
  "/:spaceId/invites",
  createLimiter(60_000, 10),
  InvitesController.deleteAll,
);
router.delete(
  "/:spaceId/invites/:code",
  createLimiter(60_000, 10),
  InvitesController.delete,
);
router.post("/:spaceId/invites/:code/keepalive", InvitesController.keepAlive);

// Members
router.get(
  "/:spaceId/members",
  createLimiter(60_000, 60),
  MembersController.getAll,
);
router.get(
  "/:spaceId/members/:userId",
  createLimiter(60_000, 60),
  MembersController.getOne,
);
router.get(
  "/:spaceId/members/:userId/profile",
  createLimiter(60_000, 60),
  SpaceProfileController.getForMember,
);
router.put(
  "/:spaceId/members",
  createLimiter(60_000, 30),
  MembersController.addMe,
);
router.delete(
  "/:spaceId/members/@me",
  createLimiter(60_000, 30),
  MembersController.removeMe,
);

// Members Voice State
router.patch(
  "/:spaceId/members/:userId/voice",
  createLimiter(30_000, 30),
  MembersController.patchVoiceModeration,
);

// Members Moderation
router.post(
  "/:spaceId/members/:userId/kick",
  createLimiter(60_000, 30),
  MembersController.kick,
);
router.patch(
  "/:spaceId/members/:userId/timeout",
  createLimiter(60_000, 30),
  MembersController.timeout,
);
router.put(
  "/:spaceId/members/:userId/ban",
  createLimiter(60_000, 10),
  MembersController.ban,
);
router.delete(
  "/:spaceId/members/:userId/unban",
  createLimiter(60_000, 10),
  MembersController.unban,
);
router.get(
  "/:spaceId/bans",
  createLimiter(60_000, 20),
  MembersController.getBans,
);
router.get(
  "/:spaceId/bans/:userId",
  createLimiter(60_000, 30),
  MembersController.getBan,
);

// Roles assignments
router.put(
  "/:spaceId/members/roles/:roleId",
  createLimiter(60_000, 30),
  MembersController.addRoleBulk,
);
router.put(
  "/:spaceId/members/:userId/roles/:roleId",
  createLimiter(60_000, 30),
  MembersController.addRole,
);
router.delete(
  "/:spaceId/members/:userId/roles/:roleId",
  createLimiter(60_000, 30),
  MembersController.removeRole,
);

// Roles
router.put(
  "/:spaceId/roles",
  createLimiter(60_000, 30),
  RolesController.create,
);
router.delete(
  "/:spaceId/roles/:roleId",
  createLimiter(60_000, 30),
  RolesController.delete,
);
router.patch(
  "/:spaceId/roles/:roleId",
  createLimiter(60_000, 30),
  RolesController.update,
);
router.put(
  "/:spaceId/roles/:roleId/icon",
  createLimiter(60_000, 15),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("role_icon", "roleId"),
  RolesController.setIcon,
);
router.delete(
  "/:spaceId/roles/:roleId/icon",
  createLimiter(60_000, 15),
  RolesController.removeIcon,
);
router.get(
  "/:spaceId/roles",
  createLimiter(60_000, 60),
  RolesController.getAll,
);
router.get(
  "/:spaceId/roles/member-counts",
  createLimiter(60_000, 60),
  RolesController.getMemberCounts,
);
router.get(
  "/:spaceId/roles/:roleId/members",
  createLimiter(60_000, 180),
  RolesController.getMembers,
);
router.get(
  "/:spaceId/roles/:roleId",
  createLimiter(60_000, 60),
  RolesController.getOne,
);

router.get(
  "/:spaceId/bridge",
  createLimiter(60_000, 60),
  SpaceBridgeController.get,
);
router.post(
  "/:spaceId/bridge",
  createLimiter(60_000, 10),
  SpaceBridgeController.create,
);
router.patch(
  "/:spaceId/bridge",
  createLimiter(60_000, 20),
  SpaceBridgeController.update,
);
router.delete(
  "/:spaceId/bridge",
  createLimiter(60_000, 10),
  SpaceBridgeController.delete,
);
router.post(
  "/:spaceId/bridge/token",
  createLimiter(60_000, 5),
  SpaceBridgeController.rotateToken,
);
router.patch(
  "/:spaceId/bridge/servers/:serverId",
  createLimiter(60_000, 30),
  SpaceBridgeController.updateServer,
);
router.put(
  "/:spaceId/bridge/discord",
  createLimiter(60_000, 20),
  SpaceBridgeController.bindDiscord,
);
router.delete(
  "/:spaceId/bridge/discord/:bindingId",
  createLimiter(60_000, 20),
  SpaceBridgeController.unbindDiscord,
);
router.put(
  "/:spaceId/bridge/voice",
  createLimiter(60_000, 20),
  SpaceBridgeController.bindVoice,
);
router.delete(
  "/:spaceId/bridge/voice/:bindingId",
  createLimiter(60_000, 20),
  SpaceBridgeController.unbindVoice,
);
router.get(
  "/:spaceId/bridge/members",
  createLimiter(60_000, 60),
  SpaceBridgeController.listMembers,
);
router.get(
  "/:spaceId/bridge/inventories",
  createLimiter(60_000, 60),
  SpaceBridgeInventoriesController.listInventories,
);
router.get(
  "/:spaceId/bridge/inventories/:minecraftUuid",
  createLimiter(60_000, 60),
  SpaceBridgeInventoriesController.getInventory,
);
router.delete(
  "/:spaceId/bridge/inventories/:minecraftUuid",
  createLimiter(60_000, 20),
  SpaceBridgeInventoriesController.deleteInventory,
);
router.post(
  "/:spaceId/bridge/players/:minecraftUuid/kick",
  createLimiter(60_000, 20),
  SpaceBridgeModerationController.kickPlayer,
);
router.post(
  "/:spaceId/bridge/players/:minecraftUuid/ban",
  createLimiter(60_000, 10),
  SpaceBridgeModerationController.banPlayer,
);
router.delete(
  "/:spaceId/bridge/players/:minecraftUuid/ban",
  createLimiter(60_000, 10),
  SpaceBridgeModerationController.unbanPlayer,
);
router.get(
  "/:spaceId/bridge/bans",
  createLimiter(60_000, 30),
  SpaceBridgeModerationController.listBans,
);

router.get(
  "/:spaceId/themes",
  createLimiter(60_000, 60),
  SpaceThemesController.getAll,
);
router.post(
  "/:spaceId/themes",
  createLimiter(60_000, 30),
  SpaceThemesController.create,
);
router.patch(
  "/:spaceId/themes/:themeId",
  createLimiter(60_000, 30),
  SpaceThemesController.update,
);
router.put(
  "/:spaceId/themes/:themeId/background",
  createLimiter(60_000, 20),
  upload.single("backgroundImage"),
  scanUploads,
  nsfwUploadCheck("space_theme_background", "themeId"),
  SpaceThemesController.putBackground,
);
router.delete(
  "/:spaceId/themes/:themeId/background",
  createLimiter(60_000, 20),
  SpaceThemesController.deleteBackground,
);
router.delete(
  "/:spaceId/themes/:themeId",
  createLimiter(60_000, 20),
  SpaceThemesController.delete,
);
router.put(
  "/:spaceId/themes/:themeId/publish",
  createLimiter(60_000, 20),
  SpaceThemesController.publish,
);
router.delete(
  "/:spaceId/themes/:themeId/publish",
  createLimiter(60_000, 20),
  SpaceThemesController.unpublish,
);

export default router;
