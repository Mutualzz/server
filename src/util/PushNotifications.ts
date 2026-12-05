import {
  channelRecipientsTable,
  channelsTable,
  db,
  pushTokensTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  userSettingsTable,
} from "@mutualzz/database";
import { readStatesTable } from "@mutualzz/database/schemas/ReadState";
import { PresenceService } from "@mutualzz/gateway/presence/Presence.service";
import { unavailableLike } from "@mutualzz/gateway/util/Calculations";
import { Logger } from "@mutualzz/logger";
import { BitField, readStateFlags } from "@mutualzz/bitfield";
import { type APIMessage, ChannelType, ReadStateType } from "@mutualzz/types";
import { and, eq, sql } from "drizzle-orm";
import {
  Expo,
  type ExpoPushMessage,
  type ExpoPushTicket,
} from "expo-server-sdk";

import {
  buildAuthorAvatarUrl,
  type PushAuthorAvatar,
} from "./pushNotificationAvatar.js";
import { formatPushNotificationBody } from "./pushNotificationContent.js";
import {
  getAllMessagePushRecipientIds,
  resolveChannelNotificationsForUsers,
} from "./notificationSettings.js";
import { shouldDeliverMessageNotification } from "@mutualzz/types";
import { bigintArray } from "./bigintArray.ts";
import { filterMessageRecipients } from "./messages/messageRecipients.ts";

const MESSAGE_PUSH_DISPLAY_MODE = "notifee";
const ANDROID_MESSAGE_CHANNEL_ID = "messages";

const logger = new Logger({ tag: "PushNotifications" });

const expoAccessToken = process.env.EXPO_ACCESS_TOKEN?.trim();

if (!expoAccessToken) {
  logger.warn(
    "EXPO_ACCESS_TOKEN is not set. Push delivery works without it unless enhanced push security is enabled in the EAS dashboard.",
  );
}

const expo = new Expo(
  expoAccessToken ? { accessToken: expoAccessToken } : undefined,
);

const APP_SCHEME = "com.mutualzz.app";
const DM_REPLY_CATEGORY_ID = "dm_reply";

interface NotifyChannel {
  id: string;
  type: ChannelType;
  spaceId?: string | null;
}

export interface MessagePushContext {
  message: APIMessage;
  channel: NotifyChannel;
  authorId: string;
  authorName: string;
  authorAvatar: PushAuthorAvatar;
  userMentionIds: string[];
  roleMentionIds: string[];
  everyoneMentioned: boolean;
  hereMentioned: boolean;
}

function shouldPushForPresence(status: string): boolean {
  if (status === "dnd" || status === "invisible") return false;
  return status === "idle" || status === "offline";
}

function shouldPushForCallPresence(status: string): boolean {
  return status !== "dnd" && status !== "invisible";
}

function buildNotificationUrl(channel: NotifyChannel): string {
  const isDm =
    channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM;

  if (isDm) {
    return `${APP_SCHEME}:///me/${channel.id}`;
  }

  return `${APP_SCHEME}:///spaces/channel/${channel.id}`;
}

async function resolveRecipientIds(
  ctx: MessagePushContext,
): Promise<Set<string>> {
  const recipients = new Set<string>();
  const isDm =
    ctx.channel.type === ChannelType.DM ||
    ctx.channel.type === ChannelType.GroupDM;

  if (isDm) {
    const rows = await db
      .select({ userId: channelRecipientsTable.userId })
      .from(channelRecipientsTable)
      .where(eq(channelRecipientsTable.channelId, BigInt(ctx.channel.id)));

    for (const row of rows) {
      const userId = row.userId.toString();
      if (userId !== ctx.authorId) recipients.add(userId);
    }

    return recipients;
  }

  for (const userId of ctx.userMentionIds) {
    if (userId !== ctx.authorId) recipients.add(userId);
  }

  if (ctx.roleMentionIds.length > 0 && ctx.channel.spaceId) {
    const uniqueRoleIds = Array.from(new Set(ctx.roleMentionIds));
    const roleMembers = await db
      .select({ userId: spaceMemberRolesTable.userId })
      .from(spaceMemberRolesTable)
      .where(
        and(
          eq(spaceMemberRolesTable.spaceId, BigInt(ctx.channel.spaceId)),
          sql`${spaceMemberRolesTable.roleId} = ANY(${bigintArray(uniqueRoleIds)})`,
        ),
      );

    for (const row of roleMembers) {
      const userId = row.userId.toString();
      if (userId !== ctx.authorId) recipients.add(userId);
    }
  }

  if ((ctx.everyoneMentioned || ctx.hereMentioned) && ctx.channel.spaceId) {
    const allMembers = await db
      .select({ userId: spaceMembersTable.userId })
      .from(spaceMembersTable)
      .where(eq(spaceMembersTable.spaceId, BigInt(ctx.channel.spaceId)));

    const memberIds = allMembers
      .map((member) => member.userId.toString())
      .filter((userId) => userId !== ctx.authorId);

    if (ctx.everyoneMentioned) {
      for (const userId of memberIds) recipients.add(userId);
    } else if (ctx.hereMentioned) {
      const presences = await PresenceService.getMany(memberIds);

      for (const memberId of memberIds)
        if (!unavailableLike(presences.get(memberId) ?? null))
          recipients.add(memberId);
    }
  }

  return recipients;
}

interface UserPushSettings {
  pushEnabled: boolean;
  pushDirectMessages: boolean;
  pushMentions: boolean;
}

const DEFAULT_PUSH_SETTINGS: UserPushSettings = {
  pushEnabled: true,
  pushDirectMessages: true,
  pushMentions: true,
};

async function getPushSettingsForUsers(
  userIds: string[],
): Promise<Map<string, UserPushSettings>> {
  if (userIds.length === 0) return new Map();

  const rows = await db
    .select({
      userId: userSettingsTable.userId,
      pushEnabled: userSettingsTable.pushEnabled,
      pushDirectMessages: userSettingsTable.pushDirectMessages,
      pushMentions: userSettingsTable.pushMentions,
    })
    .from(userSettingsTable)
    .where(sql`${userSettingsTable.userId} = ANY(${bigintArray(userIds)})`);

  const settingsByUser = new Map<string, UserPushSettings>();

  for (const row of rows) {
    settingsByUser.set(row.userId.toString(), {
      pushEnabled: row.pushEnabled,
      pushDirectMessages: row.pushDirectMessages,
      pushMentions: row.pushMentions,
    });
  }

  return settingsByUser;
}

async function getMutedUserIdsForChannel(
  channelId: string,
  userIds: string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();

  const rows = await db
    .select({
      userId: readStatesTable.userId,
      flags: readStatesTable.flags,
    })
    .from(readStatesTable)
    .where(
      and(
        eq(readStatesTable.channelId, BigInt(channelId)),
        eq(readStatesTable.type, ReadStateType.Messages),
        sql`${readStatesTable.userId} = ANY(${bigintArray(userIds)})`,
      ),
    );

  const muted = new Set<string>();

  for (const row of rows) {
    const flags = BitField.fromBits(readStateFlags, row.flags ?? 0n);
    if (flags.has("Muted")) muted.add(row.userId.toString());
  }

  return muted;
}

function shouldSendPushForSettings(
  settings: UserPushSettings,
  isDm: boolean,
  isMentionPush: boolean,
): boolean {
  if (!settings.pushEnabled) return false;
  if (isDm) return settings.pushDirectMessages;
  if (isMentionPush) return settings.pushMentions;
  return true;
}

async function getTokensForUsers(userIds: string[]) {
  if (userIds.length === 0) {
    return new Map<string, { token: string; platform: string }[]>();
  }

  const rows = await db
    .select({
      userId: pushTokensTable.userId,
      token: pushTokensTable.token,
      platform: pushTokensTable.platform,
    })
    .from(pushTokensTable)
    .where(sql`${pushTokensTable.userId} = ANY(${bigintArray(userIds)})`);

  const tokensByUser = new Map<string, { token: string; platform: string }[]>();

  for (const row of rows) {
    const userId = row.userId.toString();
    const existing = tokensByUser.get(userId) ?? [];
    existing.push({
      token: row.token,
      platform: row.platform,
    });
    tokensByUser.set(userId, existing);
  }

  return tokensByUser;
}

async function removeInvalidTokens(tokens: string[]) {
  if (tokens.length === 0) return;

  await db
    .delete(pushTokensTable)
    .where(
      sql`${pushTokensTable.token} = ANY(ARRAY[${sql.raw(tokens.map((token) => `'${token.replace(/'/g, "''")}'`).join(","))}]::text[])`,
    );
}

async function deliverPushMessages(messages: ExpoPushMessage[]) {
  const validMessages = messages.filter((message) =>
    Expo.isExpoPushToken(message.to),
  );

  if (validMessages.length === 0) return;

  const chunks = expo.chunkPushNotifications(validMessages);
  const invalidTokens: string[] = [];

  for (const chunk of chunks) {
    let tickets: ExpoPushTicket[];
    try {
      tickets = await expo.sendPushNotificationsAsync(chunk);
    } catch (error) {
      logger.warn("Failed to send push notification chunk", {
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    tickets.forEach((ticket, index) => {
      if (ticket.status !== "error") return;

      const token = chunk[index]?.to;
      if (
        token &&
        typeof token === "string" &&
        ticket.details?.error === "DeviceNotRegistered"
      ) {
        invalidTokens.push(token);
        return;
      }

      if (ticket.details?.error === "InvalidCredentials") {
        logger.error(
          "Expo push rejected request. Set EXPO_ACCESS_TOKEN if enhanced push security is enabled in EAS.",
          {
            message: ticket.message,
          },
        );
      }
    });
  }

  if (invalidTokens.length > 0) {
    await removeInvalidTokens(invalidTokens);
  }
}

export async function sendMessagePushNotifications(
  ctx: MessagePushContext,
): Promise<void> {
  const isDm =
    ctx.channel.type === ChannelType.DM ||
    ctx.channel.type === ChannelType.GroupDM;

  const mentionRecipients = await resolveRecipientIds(ctx);
  const allRecipients = new Set(mentionRecipients);

  if (!isDm && ctx.channel.spaceId) {
    const allMessageRecipients = await getAllMessagePushRecipientIds(
      ctx.channel.spaceId,
      ctx.channel.id,
      ctx.authorId,
    );
    for (const userId of allMessageRecipients) allRecipients.add(userId);
  }

  if (allRecipients.size === 0) return;

  const tokensByUser = await getTokensForUsers([...allRecipients]);
  if (tokensByUser.size === 0) return;

  const recipientIds = await filterMessageRecipients(
    ctx.channel,
    ctx.authorId,
    [...tokensByUser.keys()],
  );
  if (recipientIds.length === 0) return;

  const [pushSettingsByUser, presences, notificationsByUser] =
    await Promise.all([
      getPushSettingsForUsers(recipientIds),
      PresenceService.getMany(recipientIds),
      resolveChannelNotificationsForUsers(
        recipientIds,
        ctx.channel.id,
        ctx.channel.spaceId,
      ),
    ]);
  const directMentionIds = new Set(ctx.userMentionIds);

  const title = ctx.authorName;
  const body = formatPushNotificationBody(ctx.message.content, ctx.authorName);
  const authorAvatarUrl = buildAuthorAvatarUrl(ctx.authorAvatar);
  const url = buildNotificationUrl(ctx.channel);
  const messages: ExpoPushMessage[] = [];

  await Promise.all(
    recipientIds.map(async (userId) => {
      const userCtx = {
        isDirectMention: directMentionIds.has(userId),
        isRoleMention:
          ctx.roleMentionIds.length > 0 &&
          mentionRecipients.has(userId) &&
          !directMentionIds.has(userId),
        isEveryoneMention:
          ctx.everyoneMentioned && mentionRecipients.has(userId),
        isHereMention: ctx.hereMentioned && mentionRecipients.has(userId),
        isRegularMessage: !mentionRecipients.has(userId),
      };

      const resolved = notificationsByUser.get(userId);
      if (!resolved) return;

      if (
        !shouldDeliverMessageNotification(
          resolved.level,
          userCtx,
          resolved.suppress,
        )
      ) {
        return;
      }

      const tokens = tokensByUser.get(userId);
      if (!tokens?.length) return;

      const isMentionPush = mentionRecipients.has(userId);
      const pushSettings =
        pushSettingsByUser.get(userId) ?? DEFAULT_PUSH_SETTINGS;

      if (!shouldSendPushForSettings(pushSettings, isDm, isMentionPush)) return;

      const status = presences.get(userId)?.status ?? "offline";

      if (!shouldPushForPresence(status)) return;

      const subtitle = isDm
        ? undefined
        : isMentionPush
          ? "Mentioned you"
          : "New message";

      for (const { token, platform } of tokens) {
        const isIos = platform === "ios";
        const sharedData = {
          displayMode: MESSAGE_PUSH_DISPLAY_MODE,
          url,
          channelId: ctx.channel.id,
          conversationId: ctx.channel.id,
          messageId: ctx.message.id,
          senderId: ctx.authorId,
          senderName: ctx.authorName,
          authorAvatarUrl: authorAvatarUrl ?? "",
          title,
          body,
          subtitle: subtitle ?? "",
          pushType: isDm ? "dm" : isMentionPush ? "mention" : "message",
        };

        if (isIos) {
          messages.push({
            to: token,
            sound: "default",
            title,
            ...(subtitle ? { subtitle } : {}),
            body,
            mutableContent: true,
            ...(isDm ? { categoryId: DM_REPLY_CATEGORY_ID } : {}),
            data: sharedData,
          });
          continue;
        }

        // Notification + data so FCM shows a system tray notification when the
        // app is backgrounded or killed. Foreground still upgrades to Notifee.
        messages.push({
          to: token,
          sound: "default",
          title,
          ...(subtitle ? { subtitle } : {}),
          body,
          priority: "high",
          channelId: ANDROID_MESSAGE_CHANNEL_ID,
          ...(isDm ? { categoryId: DM_REPLY_CATEGORY_ID } : {}),
          data: sharedData,
        });
      }
    }),
  );

  await deliverPushMessages(messages);
}

export async function deletePushTokensForUser(
  userId: string,
  token?: string,
): Promise<void> {
  if (token) {
    await db
      .delete(pushTokensTable)
      .where(
        and(
          eq(pushTokensTable.userId, BigInt(userId)),
          eq(pushTokensTable.token, token),
        ),
      );
    return;
  }

  await db
    .delete(pushTokensTable)
    .where(eq(pushTokensTable.userId, BigInt(userId)));
}

export async function upsertPushToken(
  userId: string,
  token: string,
  platform: "ios" | "android",
): Promise<void> {
  if (!Expo.isExpoPushToken(token)) {
    throw new Error("Invalid Expo push token");
  }

  await db
    .insert(pushTokensTable)
    .values({
      userId: BigInt(userId),
      token,
      platform,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [pushTokensTable.userId, pushTokensTable.token],
      set: {
        platform,
        updatedAt: new Date(),
      },
    });
}

export async function sendSupportReplyPush(
  userId: string,
  ticketId: string,
  subject: string,
): Promise<void> {
  const tokensByUser = await getTokensForUsers([userId]);
  const tokens = tokensByUser.get(userId);
  if (!tokens?.length) return;

  const url = `${APP_SCHEME}:///support/tickets/${ticketId}`;
  const messages: ExpoPushMessage[] = tokens.map(({ token }) => ({
    to: token,
    sound: "default",
    title: "Support replied",
    body: subject,
    data: { url, ticketId },
  }));

  await deliverPushMessages(messages);
}

export interface CallPushContext {
  callId: string;
  channelId: string;
  channelType: ChannelType;
  callerId: string;
  callerName: string;
  recipientIds: string[];
}

export async function sendCallPushNotifications(
  ctx: CallPushContext,
): Promise<void> {
  const recipientIds = ctx.recipientIds.filter(
    (id) => id && id !== ctx.callerId,
  );
  if (recipientIds.length === 0) return;

  const tokensByUser = await getTokensForUsers(recipientIds);
  if (tokensByUser.size === 0) return;

  const pushSettingsByUser = await getPushSettingsForUsers(recipientIds);
  const url = `${APP_SCHEME}:///me/${ctx.channelId}?callId=${ctx.callId}`;
  const title = ctx.callerName;
  const body = "Incoming call";
  const messages: ExpoPushMessage[] = [];

  await Promise.all(
    recipientIds.map(async (userId) => {
      const tokens = tokensByUser.get(userId);
      if (!tokens?.length) return;

      const pushSettings =
        pushSettingsByUser.get(userId) ?? DEFAULT_PUSH_SETTINGS;
      if (!shouldSendPushForSettings(pushSettings, true, true)) return;

      const presence = await PresenceService.get(userId);
      const status = presence?.status ?? "offline";
      if (!shouldPushForCallPresence(status)) return;

      for (const { token, platform } of tokens) {
        const isIos = platform === "ios";
        const sharedData = {
          displayMode: MESSAGE_PUSH_DISPLAY_MODE,
          url,
          channelId: ctx.channelId,
          conversationId: ctx.channelId,
          callId: ctx.callId,
          senderId: ctx.callerId,
          senderName: ctx.callerName,
          title,
          body,
          pushType: "call",
        };

        if (isIos) {
          messages.push({
            to: token,
            sound: "default",
            title,
            body,
            collapseId: `call:${ctx.callId}`,
            data: sharedData,
            categoryId: DM_REPLY_CATEGORY_ID,
          });
        } else {
          messages.push({
            to: token,
            sound: "default",
            title,
            body,
            channelId: ANDROID_MESSAGE_CHANNEL_ID,
            collapseId: `call:${ctx.callId}`,
            data: sharedData,
          });
        }
      }
    }),
  );

  await deliverPushMessages(messages);
}

export async function cancelCallPushNotifications(ctx: {
  callId: string;
  channelId: string;
  recipientIds: string[];
}): Promise<void> {
  const recipientIds = ctx.recipientIds.filter(Boolean);
  if (recipientIds.length === 0) return;

  const tokensByUser = await getTokensForUsers(recipientIds);
  if (tokensByUser.size === 0) return;

  const messages: ExpoPushMessage[] = [];

  for (const userId of recipientIds) {
    const tokens = tokensByUser.get(userId);
    if (!tokens?.length) continue;

    for (const { token, platform } of tokens) {
      const sharedData = {
        displayMode: MESSAGE_PUSH_DISPLAY_MODE,
        channelId: ctx.channelId,
        conversationId: ctx.channelId,
        callId: ctx.callId,
        pushType: "call_end",
      };

      if (platform === "ios") {
        messages.push({
          to: token,
          collapseId: `call:${ctx.callId}`,
          data: sharedData,
          _contentAvailable: true,
        });
      } else {
        messages.push({
          to: token,
          collapseId: `call:${ctx.callId}`,
          channelId: ANDROID_MESSAGE_CHANNEL_ID,
          data: sharedData,
          priority: "normal",
        });
      }
    }
  }

  await deliverPushMessages(messages);
}

export interface InboxPushInput {
  userId: string;
  title: string;
  body: string;
  channelId?: string | null;
  messageId?: string | null;
  notificationType?: string;
}

export async function sendInboxPush(input: InboxPushInput): Promise<void> {
  const settings =
    (await getPushSettingsForUsers([input.userId])).get(input.userId) ??
    DEFAULT_PUSH_SETTINGS;
  if (!settings.pushEnabled) return;

  const presence = await PresenceService.get(input.userId);
  if (!shouldPushForPresence(presence?.status ?? "offline")) return;

  const tokens = (await getTokensForUsers([input.userId])).get(input.userId);
  if (!tokens?.length) return;

  let url = `${APP_SCHEME}:///`;
  if (input.channelId) {
    const channel = await db.query.channelsTable.findFirst({
      columns: { id: true, type: true, spaceId: true },
      where: eq(channelsTable.id, BigInt(input.channelId)),
    });
    if (channel)
      url = buildNotificationUrl({
        id: channel.id.toString(),
        type: channel.type,
        spaceId: channel.spaceId?.toString() ?? null,
      });
  }

  await deliverPushMessages(
    tokens.map(({ token }) => ({
      to: token,
      sound: "default",
      title: input.title,
      body: input.body,
      data: {
        url,
        pushType: "inbox",
        ...(input.channelId && { channelId: input.channelId }),
        ...(input.messageId && { messageId: input.messageId }),
        ...(input.notificationType && {
          notificationType: input.notificationType,
        }),
      },
    })),
  );
}
