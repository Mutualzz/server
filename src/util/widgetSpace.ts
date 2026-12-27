import { channelFlags } from "@mutualzz/bitfield";
import {
  channelsTable,
  db,
  messagesTable,
  readStatesTable,
  spaceMembersTable,
  usersTable,
} from "@mutualzz/database";
import { filterReadable } from "@mutualzz/gateway/util/MessageAccess";
import { VoiceStateRedis } from "@mutualzz/gateway/voice/VoiceState.redis";
import {
  type APIChannel,
  CDNRoutes,
  ChannelType,
  HttpException,
  HttpStatusCode,
  ImageFormat,
  isChannelHiddenByFollows,
  isThreadChannelType,
  ReadStateType,
} from "@mutualzz/types";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getSpaceChannelFollows } from "./channelFollows.ts";
import {
  getExpression,
  getMember,
  getMemberRoles,
  getSpaceHydrated,
} from "./Helpers.ts";
import { canSeeNsfw, isNsfwChannel } from "./nsfw.ts";
import { filterVisibleChannelsForUser } from "./permissions/util.ts";
import { buildAuthorAvatarUrl, buildCdnUrl } from "./pushNotificationAvatar.js";
import { isMuted, readCursor } from "./widgetInbox.ts";

const VOICE_CHANNEL_LIMIT = 3;
const VOICE_MEMBER_LIMIT = 5;

export interface WidgetVoiceChannel {
  id: string;
  name: string;
  iconEmoji: string | null;
  iconUrl: string | null;
  iconRounded: boolean;
  memberCount: number;
  members: { name: string; avatarUrl: string | null }[];
}

export interface WidgetSpace {
  id: string;
  name: string;
  iconUrl: string | null;
  bannerUrl: string | null;
  bannerColor: string | null;
  unreadCount: number;
  mentionCount: number;
  voiceMemberCount: number;
  voiceChannels: WidgetVoiceChannel[];
  checkedAt: number;
}

const countUnread = async (
  userId: string,
  spaceId: string,
  visibleChannels: APIChannel[],
) => {
  const [rows, follows] = await Promise.all([
    db
      .select({
        channelId: channelsTable.id,
        type: channelsTable.type,
        mentionCount: readStatesTable.mentionCount,
        flags: readStatesTable.flags,
        notificationLevel: readStatesTable.notificationLevel,
        mutedUntil: readStatesTable.mutedUntil,
        hasUnread: sql<boolean>`${messagesTable.id} is not null and ${messagesTable.id} > ${readCursor} and ${messagesTable.authorId} is distinct from ${BigInt(userId)}`,
      })
      .from(readStatesTable)
      .innerJoin(channelsTable, eq(channelsTable.id, readStatesTable.channelId))
      .leftJoin(
        messagesTable,
        eq(messagesTable.id, channelsTable.lastMessageId),
      )
      .where(
        and(
          eq(readStatesTable.userId, BigInt(userId)),
          eq(readStatesTable.type, ReadStateType.Messages),
          eq(channelsTable.spaceId, BigInt(spaceId)),
        ),
      ),
    getSpaceChannelFollows(userId, spaceId),
  ]);

  const visibleById = new Map(
    visibleChannels.map((channel) => [String(channel.id), channel]),
  );
  const threadMentions = await filterReadable(
    userId,
    rows.filter((row) => isThreadChannelType(row.type) && row.mentionCount > 0),
  );
  let unreadCount = 0;
  let mentionCount = threadMentions.reduce(
    (total, row) => total + row.mentionCount,
    0,
  );

  for (const row of rows) {
    const channel = visibleById.get(row.channelId.toString());
    if (!channel) continue;
    mentionCount += row.mentionCount;

    const isHidden = isChannelHiddenByFollows(
      follows,
      String(channel.id),
      channel.parentId ? String(channel.parentId) : null,
    );
    const isQuiet =
      channel.type === ChannelType.Voice || isHidden || isMuted(row);
    if (row.mentionCount > 0 || (row.hasUnread && !isQuiet)) unreadCount += 1;
  }

  return { unreadCount, mentionCount };
};

const channelIcon = async (channel: APIChannel) => {
  const iconRounded =
    (BigInt(channel.flags ?? 0) & channelFlags.RoundedIcon) !== 0n;
  if (channel.iconEmojiId) {
    const expression = await getExpression(String(channel.iconEmojiId));
    const iconUrl = expression
      ? buildCdnUrl(
          CDNRoutes.expression(
            String(expression.id),
            expression.assetHash,
            ImageFormat.PNG,
            64,
          ),
        )
      : null;
    return { iconEmoji: null, iconUrl: iconUrl ?? null, iconRounded: false };
  }
  if (channel.iconEmojiName)
    return {
      iconEmoji: channel.iconEmojiName,
      iconUrl: null,
      iconRounded: false,
    };

  const iconUrl = channel.icon
    ? buildCdnUrl(
        CDNRoutes.channelIcon(
          String(channel.id),
          channel.icon,
          ImageFormat.PNG,
          64,
        ),
      )
    : null;
  return { iconEmoji: null, iconUrl: iconUrl ?? null, iconRounded };
};

const activeVoiceChannels = async (
  spaceId: string,
  visibleChannels: APIChannel[],
) => {
  const voiceChannels = visibleChannels.filter(
    (channel) => channel.type === ChannelType.Voice,
  );
  const active = (
    await Promise.all(
      voiceChannels.map(async (channel) => ({
        channel,
        states: (
          await VoiceStateRedis.listChannelStates(spaceId, String(channel.id))
        ).sort((left, right) => left.joinedAt - right.joinedAt),
      })),
    )
  )
    .filter(({ states }) => states.length > 0)
    .sort((left, right) => right.states.length - left.states.length);

  const shown = await Promise.all(
    active.slice(0, VOICE_CHANNEL_LIMIT).map(async (entry) => ({
      ...entry,
      icon: await channelIcon(entry.channel),
      shownIds: entry.states
        .slice(0, VOICE_MEMBER_LIMIT)
        .map((state) => String(state.userId)),
    })),
  );
  const shownIds = shown.flatMap((entry) => entry.shownIds).map(BigInt);
  const users =
    shownIds.length > 0
      ? await db
          .select({
            id: usersTable.id,
            username: usersTable.username,
            globalName: usersTable.globalName,
            avatar: usersTable.avatar,
            defaultAvatar: usersTable.defaultAvatar,
            nickname: spaceMembersTable.nickname,
          })
          .from(usersTable)
          .leftJoin(
            spaceMembersTable,
            and(
              eq(spaceMembersTable.userId, usersTable.id),
              eq(spaceMembersTable.spaceId, BigInt(spaceId)),
            ),
          )
          .where(inArray(usersTable.id, shownIds))
      : [];
  const usersById = new Map(users.map((user) => [user.id.toString(), user]));

  return {
    voiceMemberCount: active.reduce(
      (total, { states }) => total + states.length,
      0,
    ),
    voiceChannels: shown.map(
      (entry): WidgetVoiceChannel => ({
        id: String(entry.channel.id),
        name: entry.channel.name ?? "voice",
        ...entry.icon,
        memberCount: entry.states.length,
        members: entry.shownIds.flatMap((memberId) => {
          const user = usersById.get(memberId);
          if (!user) return [];
          return [
            {
              name: user.nickname || user.globalName || user.username,
              avatarUrl:
                buildAuthorAvatarUrl({ ...user, id: memberId }) ?? null,
            },
          ];
        }),
      }),
    ),
  };
};

export const getWidgetSpace = async (
  userId: string,
  spaceId: string,
): Promise<WidgetSpace> => {
  const isMember = await getMember(spaceId, userId, true);
  const space = isMember ? await getSpaceHydrated(spaceId) : null;
  if (!space)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  const [roles, viewerCanSeeNsfw] = await Promise.all([
    getMemberRoles(spaceId, userId),
    canSeeNsfw(userId),
  ]);
  const visibleChannels = filterVisibleChannelsForUser(
    space,
    BigInt(userId),
    roles.map((role) => String(role.id)),
  ).filter((channel) => viewerCanSeeNsfw || !isNsfwChannel(channel, space));
  const showImages = viewerCanSeeNsfw || !space.nsfw;

  const [unread, voice] = await Promise.all([
    countUnread(userId, spaceId, visibleChannels),
    activeVoiceChannels(spaceId, visibleChannels),
  ]);

  return {
    id: spaceId,
    name: space.name,
    iconUrl:
      showImages && space.icon
        ? (buildCdnUrl(
            CDNRoutes.spaceIcon(spaceId, space.icon, ImageFormat.PNG, 128),
          ) ?? null)
        : null,
    bannerUrl:
      showImages && space.banner
        ? (buildCdnUrl(CDNRoutes.spaceBanner(spaceId, space.banner)) ?? null)
        : null,
    bannerColor: space.bannerColor ?? null,
    ...unread,
    ...voice,
    checkedAt: Date.now(),
  };
};
