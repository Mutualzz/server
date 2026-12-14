import { ChannelType } from "@mutualzz/types";
import { isBlockedBetween } from "./blocks";
import { fireAndForgetAll } from "./fireAndForget";
import { getChannel, getMember, isChannelRecipient } from "./Helpers";
import { requireChannelPermissions } from "./permissions/channel";
import { emitEvent } from "./RabbitMQ";

export async function canTypeInChannel(userId: string, channelId: string) {
  const channel = await getChannel(channelId);
  if (!channel) return false;

  if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM) {
    if (!(await isChannelRecipient(channel.id, userId))) return false;

    const otherRecipientIds = (channel.recipientIds ?? []).filter(
      (recipientId: string) => recipientId !== userId,
    );
    for (const recipientId of otherRecipientIds) {
      if (await isBlockedBetween(userId, recipientId)) return false;
    }
    return true;
  }

  if (!channel.spaceId || channel.type === ChannelType.Forum) return false;
  if (!(await getMember(channel.spaceId, userId, true))) return false;

  try {
    await requireChannelPermissions({
      channelId: channel.id,
      userId,
      needed: ["ViewChannel", "SendMessages"],
    });
    return true;
  } catch {
    return false;
  }
}

export function emitTypingStart(userId: string, channelId: string) {
  fireAndForgetAll([
    {
      label: "event:TypingStart",
      run: () =>
        emitEvent({
          event: "TypingStart",
          channel_id: channelId,
          data: { channelId, userId },
        }),
    },
  ]);
}
