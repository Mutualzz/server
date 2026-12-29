import { channelFlags, spaceFlags, userFlags } from "@mutualzz/bitfield";
import { getCache, setCache } from "@mutualzz/cache";
import { db, userSettingsTable } from "@mutualzz/database";
import {
  messagesHaveNsfwMedia,
  messagesNeedMediaCheck,
  type MessageMedia,
  stripNsfwMessageMedia,
} from "./nsfwMedia.ts";
import {
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  normalizeUserSettings,
  type APIChannel,
  type APISpace,
  type APIUserSettings,
} from "@mutualzz/types";
import { eq } from "drizzle-orm";

import { getBotOwnerId } from "./bots.ts";
import { execNormalized } from "./dbHelpers.ts";

type FlagValue = bigint | string | number | null | undefined;

export const isSpaceNsfwLocked = (flags: FlagValue) =>
  (BigInt(flags ?? 0) & spaceFlags.NsfwLocked) !== 0n;

export const isChannelNsfwLocked = (flags: FlagValue) =>
  (BigInt(flags ?? 0) & channelFlags.NsfwLocked) !== 0n;

export const assertNsfwUnlockAllowed = (
  kind: "space" | "channel",
  wantsNsfw: boolean | undefined,
  current: { nsfw?: boolean | null; flags?: FlagValue },
) => {
  if (wantsNsfw !== false || !current.nsfw) return;
  const locked =
    kind === "space"
      ? isSpaceNsfwLocked(current.flags)
      : isChannelNsfwLocked(current.flags);
  if (!locked) return;
  throw new HttpException(
    HttpStatusCode.Forbidden,
    `Mutualzz staff marked this ${kind} NSFW. Only staff can change that`,
  );
};
import { getChannel, getSpace, getUser } from "./Helpers.ts";

const getUserSettings = async (userId: string) => {
  const cached = await getCache("userSettings", userId);
  if (cached) return cached;

  const settings = await execNormalized<APIUserSettings | null>(
    db.query.userSettingsTable
      .findFirst({ where: eq(userSettingsTable.userId, BigInt(userId)) })
      .then((row) => (row ? normalizeUserSettings(row) : null)),
  );
  if (settings) await setCache("userSettings", userId, settings);
  return settings;
};

export const canSeeNsfw = async (userId: string) => {
  const user = await getUser(userId, true);
  if (!user) return false;

  if ((BigInt(user.flags) & userFlags.Bot) !== 0n) {
    const ownerId = await getBotOwnerId(userId);
    const owner = ownerId ? await getUser(ownerId, true) : null;
    return owner?.ageVerifiedAt != null;
  }

  const settings = await getUserSettings(userId);
  return settings?.nsfwEnabled === true && user.ageVerifiedAt != null;
};

export const isNsfwSpace = (space: Pick<APISpace, "nsfw"> | null | undefined) =>
  space?.nsfw === true;

export const isNsfwChannel = (
  channel: Pick<APIChannel, "nsfw">,
  space?: Pick<APISpace, "nsfw"> | null,
) => channel.nsfw === true || isNsfwSpace(space);

export const filterNsfwViewers = async (userIds: string[]) => {
  const allowed = await Promise.all(userIds.map(canSeeNsfw));
  return userIds.filter((_userId, index) => allowed[index]);
};

export const hideNsfwSpacePreview = async (
  space: Pick<APISpace, "nsfw" | "icon" | "description"> | null | undefined,
  viewerId: string | undefined,
) => {
  if (!space?.nsfw) return;
  if (viewerId && (await canSeeNsfw(viewerId))) return;
  space.icon = null;
  space.description = null;
};

export const assertCanMarkNsfw = async (userId: string) => {
  if (await canSeeNsfw(userId)) return;
  throw new HttpException(
    HttpStatusCode.Forbidden,
    "Turn on NSFW content in your settings before marking something as NSFW",
  );
};

export const stripNsfwMessagesFor = async <
  Message extends MessageMedia & { repliedTo?: MessageMedia | null },
>(
  messages: Message[],
  viewerId: string,
) => {
  if (!messagesNeedMediaCheck(messages)) return messages;
  const viewerCanSeeNsfw = messagesHaveNsfwMedia(messages)
    ? await canSeeNsfw(viewerId)
    : true;
  return messages.map((message) =>
    stripNsfwMessageMedia(message, viewerId, viewerCanSeeNsfw),
  );
};

export const isNsfwChannelId = async (channelId: string) => {
  const eventChannel = await getChannel(channelId);
  const channel =
    eventChannel &&
    isThreadChannelType(eventChannel.type) &&
    eventChannel.parentId
      ? await getChannel(String(eventChannel.parentId))
      : eventChannel;
  if (!channel?.spaceId) return false;
  return isNsfwChannel(channel, await getSpace(channel.spaceId));
};

export const assertNsfwMediaAllowed = async (channelId: string) => {
  if (await isNsfwChannelId(channelId)) return;
  throw new HttpException(
    HttpStatusCode.Forbidden,
    "NSFW media can only be posted in NSFW channels",
  );
};

export { stripNsfwMessageMedia };
