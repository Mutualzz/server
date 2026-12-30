import { BitField, permissionFlags } from "@mutualzz/bitfield";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getChannel, isChannelRecipient } from "../Helpers";
import { requireChannelPermissions } from "./channel";

const DM_PERMISSIONS = BitField.fromBits(permissionFlags, 0n).add(
  "ViewChannel",
  "SendMessages",
  "ReadMessageHistory",
  "AttachFiles",
  "EmbedLinks",
  "UseExternalEmojis",
  "UseExternalStickers",
  "UseApplicationCommands",
  "UseExternalApps",
);

type RequireChannelAccessOptions = Parameters<
  typeof requireChannelPermissions
>[0];

type SpaceChannelAccess = Awaited<ReturnType<typeof requireChannelPermissions>>;

type ChannelAccess = Omit<SpaceChannelAccess, "space"> & {
  space: SpaceChannelAccess["space"] | null;
};

export const requireChannelAccess = async (
  options: RequireChannelAccessOptions,
): Promise<ChannelAccess> => {
  const channel = await getChannel(options.channelId);
  if (!channel || channel.spaceId) return requireChannelPermissions(options);

  if (!(await isChannelRecipient(channel.id, options.userId)))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not part of this DM Channel",
    );

  return { space: null, channel, permissions: DM_PERMISSIONS };
};
