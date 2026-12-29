import ChannelsController from "@mutualzz/rest/controllers/channels/channels.controller.ts";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import ChannelPermissionOverwritesController from "@mutualzz/rest/controllers/channels/channelPermissionOverwrites.controller.ts";
import MessagesController from "@mutualzz/rest/controllers/messages.controller.ts";
import ReactionsController from "@mutualzz/rest/controllers/reactions.controller.ts";
import ScheduledMessagesController from "@mutualzz/rest/controllers/scheduledMessages.controller.ts";
import { MAX_COMMAND_FILES } from "@mutualzz/types";
import { createLimiter, createRouter } from "@mutualzz/util";
import { attachmentUpload, scanUploads, upload } from "@mutualzz/rest";
import uploadQuotaMiddleware from "@mutualzz/rest/middlewares/uploadQuota.middleware";
import DMsController from "@mutualzz/rest/controllers/channels/dms.controller.ts";
import ThreadsController from "@mutualzz/rest/controllers/channels/threads.controller.ts";
import ForumsController from "@mutualzz/rest/controllers/channels/forums.controller.ts";
import SoundboardController from "@mutualzz/rest/controllers/soundboard.controller.ts";
import ApplicationCommandsController from "@mutualzz/rest/controllers/applicationCommands.controller";
import InteractionsController from "@mutualzz/rest/controllers/interactions.controller";

const router = createRouter();

// Channel management
router.post(
  "/",
  createLimiter(60_000, 15),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("channel_icon"),
  ChannelsController.create,
);
router.post("/@me", createLimiter(5_000, 10), DMsController.createDM);
router.post(
  "/@me/group",
  createLimiter(5_000, 10),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("channel_icon"),
  DMsController.createGroupDM,
);
router.delete(
  "/@me/group/:channelId",
  createLimiter(10_000, 50),
  DMsController.leaveGroupDM,
);
router.delete(
  "/@me/group/:channelId/delete",
  createLimiter(10_000, 10),
  DMsController.deleteGroupDM,
);
router.put(
  "/@me/group/:channelId/recipients",
  createLimiter(5_000, 10),
  DMsController.addRecipient,
);
router.delete(
  "/@me/group/:channelId/recipients/:recipientId",
  createLimiter(5_000, 10),
  DMsController.removeRecipient,
);
router.post(
  "/@me/:channelId/open",
  createLimiter(60_000, 60),
  DMsController.reopen,
);
router.delete(
  "/@me/:channelId",
  createLimiter(10_000, 50),
  DMsController.closeDM,
);
router.patch("/bulk", createLimiter(60_000, 10), ChannelsController.updateBulk);
router.get("/:channelId", createLimiter(60_000, 60), ChannelsController.getOne);
router.get(
  "/:channelId/commands",
  createLimiter(60_000, 60),
  ApplicationCommandsController.listForChannel,
);
router.post(
  "/:channelId/interactions",
  createLimiter(10_000, 10),
  uploadQuotaMiddleware,
  attachmentUpload.array("attachments", MAX_COMMAND_FILES),
  scanUploads,
  ApplicationCommandsController.run,
);
router.post(
  "/:channelId/interactions/autocomplete",
  createLimiter(10_000, 50),
  ApplicationCommandsController.requestChoices,
);
router.post(
  "/:channelId/send-soundboard-sound",
  createLimiter(10_000, 5),
  SoundboardController.send,
);
router.patch(
  "/:channelId",
  createLimiter(60_000, 20),
  upload.single("icon"),
  scanUploads,
  nsfwUploadCheck("channel_icon", "channelId"),
  ChannelsController.update,
);
router.delete(
  "/:channelId",
  createLimiter(60_000, 15),
  ChannelsController.delete,
);

// Threads
router.post(
  "/:channelId/threads",
  createLimiter(60_000, 10),
  ThreadsController.create,
);
router.get(
  "/:channelId/threads",
  createLimiter(60_000, 60),
  ThreadsController.list,
);
router.patch(
  "/:channelId/thread",
  createLimiter(60_000, 30),
  ThreadsController.update,
);
router.get(
  "/:channelId/thread-members",
  createLimiter(60_000, 30),
  ThreadsController.getMembers,
);
router.put(
  "/:channelId/thread-members/:userId",
  createLimiter(10_000, 10),
  ThreadsController.addMember,
);
router.delete(
  "/:channelId/thread-members/:userId",
  createLimiter(10_000, 10),
  ThreadsController.removeMember,
);

// Forums
router.get(
  "/:channelId/forum",
  createLimiter(60_000, 60),
  ForumsController.get,
);
router.patch(
  "/:channelId/forum",
  createLimiter(60_000, 20),
  ForumsController.update,
);
router.post(
  "/:channelId/forum-posts",
  createLimiter(60_000, 10),
  uploadQuotaMiddleware,
  attachmentUpload.array("attachments", 10),
  scanUploads,
  ForumsController.createPost,
);

// Permission overwrites
router.put(
  "/:channelId/permissions",
  createLimiter(60_000, 30),
  ChannelPermissionOverwritesController.replace,
);
router.put(
  "/:channelId/permissions/:targetId",
  createLimiter(60_000, 30),
  ChannelPermissionOverwritesController.add,
);
router.delete(
  "/:channelId/permissions/:targetId",
  createLimiter(60_000, 30),
  ChannelPermissionOverwritesController.remove,
);

// Message management
router.post(
  "/:channelId/messages",
  createLimiter(5_000, 10),
  uploadQuotaMiddleware,
  attachmentUpload.array("attachments", 10),
  scanUploads,
  MessagesController.create,
);
router.post(
  "/:channelId/scheduled-messages",
  createLimiter(10_000, 10),
  uploadQuotaMiddleware,
  attachmentUpload.array("attachments", 10),
  scanUploads,
  ScheduledMessagesController.create,
);
router.patch(
  "/:channelId/messages/:messageId",
  createLimiter(60_000, 20),
  MessagesController.update,
);
router.get(
  `/:channelId/messages/pins`,
  createLimiter(60_000, 60),
  MessagesController.getPinned,
);
router.put(
  "/:channelId/messages/:messageId/pin",
  createLimiter(60_000, 20),
  MessagesController.pin,
);
router.delete(
  "/:channelId/messages/:messageId/pin",
  createLimiter(60_000, 20),
  MessagesController.unpin,
);
router.get(
  "/:channelId/messages/search",
  createLimiter(60_000, 30),
  MessagesController.search,
);
router.get(
  `/:channelId/messages`,
  createLimiter(60_000, 60),
  MessagesController.getAll,
);
router.delete(
  "/:channelId/messages/:messageId",
  createLimiter(60_000, 20),
  MessagesController.delete,
);
router.post(
  "/:channelId/messages/:messageId/interactions",
  createLimiter(10_000, 20),
  InteractionsController.interactWithComponent,
);

// Message reactions
router.put(
  "/:channelId/messages/:messageId/reactions/@me",
  createLimiter(5_000, 20),
  ReactionsController.add,
);
router.delete(
  "/:channelId/messages/:messageId/reactions/@me",
  createLimiter(5_000, 20),
  ReactionsController.removeOwn,
);
router.delete(
  "/:channelId/messages/:messageId/reactions/emoji",
  createLimiter(60_000, 10),
  ReactionsController.removeEmoji,
);
router.get(
  "/:channelId/messages/:messageId/reactions",
  createLimiter(60_000, 60),
  ReactionsController.getUsers,
);
router.delete(
  "/:channelId/messages/:messageId/reactions",
  createLimiter(60_000, 10),
  ReactionsController.removeAll,
);
router.delete(
  "/:channelId/messages/:messageId/reactions/:userId",
  createLimiter(5_000, 20),
  ReactionsController.removeUser,
);

// Read State Management
router.post(
  "/:channelId/messages/:messageId/ack",
  createLimiter(5_000, 15),
  MessagesController.ack,
);
router.post("/ack-bulk", createLimiter(20_000, 10), MessagesController.ackBulk);
router.patch(
  "/:channelId/read-state",
  createLimiter(20_000, 20),
  MessagesController.patchReadState,
);

// Typing
router.post(
  "/:channelId/typing",
  createLimiter(10_000, 5),
  ChannelsController.typing,
);

export default router;
