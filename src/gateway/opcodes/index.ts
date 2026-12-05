import { onLazyRequest } from "./LazyRequest";
import { GatewayOpcodes, type GatewayPayload } from "@mutualzz/types";
import type { WebSocket } from "../util/WebSocket";
import { onHeartbeat } from "./Heartbeat";
import { onIdentify } from "./Identify";
import { onResume } from "./Resume";
import { onPresenceUpdate } from "./PresenceUpdate.ts";
import { onPresenceScheduleSet } from "./PresenceScheduleSet.ts";
import { onPresenceScheduleClear } from "./PresenceScheduleClear.ts";
import { onCustomStatusScheduleSet } from "./CustomStatusScheduleSet.ts";
import { onCustomStatusScheduleClear } from "./CustomStatusScheduleClear.ts";
import { onVoiceStateUpdate } from "@mutualzz/gateway/opcodes/VoiceStateUpdate.ts";
import {
  onSubscribeUser,
  onUnsubscribeUser,
} from "@mutualzz/gateway/opcodes/SubscribeUser.ts";
import { onCallCreate } from "./CallCreate";
import { onCallRespond } from "./CallRespond";
import {
  onInventorySubscribe,
  onInventoryUnsubscribe,
} from "./InventorySubscribe.ts";
import { onInventoryEdit, onInventoryEditCancel } from "./InventoryEdit.ts";
import { onLyricsRequest } from "./LyricsRequest.ts";
import { onActivityArtUpload } from "./ActivityArtUpload.ts";
import {
  onBookmarkAdd,
  onBookmarkList,
  onBookmarkRemove,
} from "./Bookmarks.ts";
import {
  onReminderDelete,
  onReminderList,
  onReminderSet,
} from "./Reminders.ts";
import { onSpaceMemberProfileUpdate } from "./SpaceMemberProfile.ts";
import { onPartnerApplicationSubmit, onSpaceVanityGet } from "./SpaceVanity.ts";
import {
  onStaffApplicationList,
  onStaffApplicationReview,
} from "./StaffApplications.ts";
import { onStaffQueueCounts } from "./StaffQueues.ts";
import {
  onStaffActionList,
  onStaffActorList,
  onStaffReportList,
  onStaffSpaceNoteAdd,
  onStaffSpaceNoteList,
} from "./StaffRecords.ts";
import {
  onStaffSpaceActionList,
  onStaffSpaceDelete,
  onStaffSpaceFlagSet,
  onStaffSpaceGet,
  onStaffSpaceList,
  onStaffSpaceLockdownSet,
  onStaffSpaceVanitySet,
} from "./StaffSpaces.ts";
import {
  onScheduledMessageDelete,
  onScheduledMessageEdit,
} from "./ScheduledMessages.ts";
import {
  onNotificationDelete,
  onNotificationList,
  onNotificationMarkRead,
} from "./Notifications.ts";
import {
  onMentionClearAll,
  onMentionDismiss,
  onMentionList,
} from "./Mentions.ts";
import { onDiscordImportExecute } from "./DiscordImport.ts";
import { onRequestSpaceMembers } from "./RequestSpaceMembers.ts";
import { onBridgeServerRemove } from "./BridgeServerRemove.ts";
import { onBridgeServerSettings } from "./BridgeServerSettings.ts";
import { onBridgeSetupCode, onBridgeSetupRedeem } from "./BridgeSetup.ts";
import { onOnboardingUpdate } from "./Onboarding.ts";
import { onTypingStart } from "./TypingStart.ts";

export type OPCodeHandler = (this: WebSocket, data: GatewayPayload) => unknown;

export default {
  [GatewayOpcodes.Heartbeat]: onHeartbeat,
  [GatewayOpcodes.Resume]: onResume,
  [GatewayOpcodes.Identify]: onIdentify,
  [GatewayOpcodes.LazyRequest]: onLazyRequest,
  [GatewayOpcodes.PresenceUpdate]: onPresenceUpdate,
  [GatewayOpcodes.PresenceScheduleSet]: onPresenceScheduleSet,
  [GatewayOpcodes.PresenceScheduleClear]: onPresenceScheduleClear,
  [GatewayOpcodes.CustomStatusScheduleSet]: onCustomStatusScheduleSet,
  [GatewayOpcodes.CustomStatusScheduleClear]: onCustomStatusScheduleClear,
  [GatewayOpcodes.VoiceStateUpdate]: onVoiceStateUpdate,
  [GatewayOpcodes.SubscribeUser]: onSubscribeUser,
  [GatewayOpcodes.UnsubscribeUser]: onUnsubscribeUser,
  [GatewayOpcodes.CallCreate]: onCallCreate,
  [GatewayOpcodes.CallRespond]: onCallRespond,
  [GatewayOpcodes.InventorySubscribe]: onInventorySubscribe,
  [GatewayOpcodes.InventoryUnsubscribe]: onInventoryUnsubscribe,
  [GatewayOpcodes.InventoryEdit]: onInventoryEdit,
  [GatewayOpcodes.InventoryEditCancel]: onInventoryEditCancel,
  [GatewayOpcodes.LyricsRequest]: onLyricsRequest,
  [GatewayOpcodes.ActivityArtUpload]: onActivityArtUpload,
  [GatewayOpcodes.BookmarkAdd]: onBookmarkAdd,
  [GatewayOpcodes.BookmarkRemove]: onBookmarkRemove,
  [GatewayOpcodes.BookmarkList]: onBookmarkList,
  [GatewayOpcodes.ReminderSet]: onReminderSet,
  [GatewayOpcodes.SpaceMemberProfileUpdate]: onSpaceMemberProfileUpdate,
  [GatewayOpcodes.ReminderDelete]: onReminderDelete,
  [GatewayOpcodes.ReminderList]: onReminderList,
  [GatewayOpcodes.ScheduledMessageEdit]: onScheduledMessageEdit,
  [GatewayOpcodes.ScheduledMessageDelete]: onScheduledMessageDelete,
  [GatewayOpcodes.NotificationList]: onNotificationList,
  [GatewayOpcodes.NotificationMarkRead]: onNotificationMarkRead,
  [GatewayOpcodes.NotificationDelete]: onNotificationDelete,
  [GatewayOpcodes.MentionList]: onMentionList,
  [GatewayOpcodes.MentionDismiss]: onMentionDismiss,
  [GatewayOpcodes.MentionClearAll]: onMentionClearAll,
  [GatewayOpcodes.DiscordImportExecute]: onDiscordImportExecute,
  [GatewayOpcodes.RequestSpaceMembers]: onRequestSpaceMembers,
  [GatewayOpcodes.BridgeSetupCode]: onBridgeSetupCode,
  [GatewayOpcodes.BridgeSetupRedeem]: onBridgeSetupRedeem,
  [GatewayOpcodes.BridgeServerRemove]: onBridgeServerRemove,
  [GatewayOpcodes.BridgeServerSettings]: onBridgeServerSettings,
  [GatewayOpcodes.StaffSpaceList]: onStaffSpaceList,
  [GatewayOpcodes.StaffSpaceFlagSet]: onStaffSpaceFlagSet,
  [GatewayOpcodes.StaffSpaceGet]: onStaffSpaceGet,
  [GatewayOpcodes.StaffSpaceActionList]: onStaffSpaceActionList,
  [GatewayOpcodes.StaffSpaceLockdownSet]: onStaffSpaceLockdownSet,
  [GatewayOpcodes.StaffSpaceDelete]: onStaffSpaceDelete,
  [GatewayOpcodes.StaffQueueCounts]: onStaffQueueCounts,
  [GatewayOpcodes.StaffSpaceVanitySet]: onStaffSpaceVanitySet,
  [GatewayOpcodes.StaffSpaceNoteList]: onStaffSpaceNoteList,
  [GatewayOpcodes.StaffSpaceNoteAdd]: onStaffSpaceNoteAdd,
  [GatewayOpcodes.StaffReportList]: onStaffReportList,
  [GatewayOpcodes.StaffActionList]: onStaffActionList,
  [GatewayOpcodes.StaffActorList]: onStaffActorList,
  [GatewayOpcodes.SpaceVanityGet]: onSpaceVanityGet,
  [GatewayOpcodes.PartnerApplicationSubmit]: onPartnerApplicationSubmit,
  [GatewayOpcodes.StaffApplicationList]: onStaffApplicationList,
  [GatewayOpcodes.StaffApplicationReview]: onStaffApplicationReview,
  [GatewayOpcodes.OnboardingUpdate]: onOnboardingUpdate,
  [GatewayOpcodes.TypingStart]: onTypingStart,
} as unknown as Record<keyof typeof GatewayOpcodes, OPCodeHandler>;
