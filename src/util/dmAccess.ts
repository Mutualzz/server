import { channelRecipientsTable, db } from "@mutualzz/database";
import { type APIChannel, ChannelType } from "@mutualzz/types";
import { and, eq, ne } from "drizzle-orm";
import { isBlockedBetween } from "./blocks.ts";
import { assertCanDm } from "./privacy.ts";

type DmChannel = Pick<APIChannel, "id" | "type">;

export const loadOtherRecipientIds = async (
  channelId: string,
  userId: string,
) => {
  const recipients = await db
    .select({ userId: channelRecipientsTable.userId })
    .from(channelRecipientsTable)
    .where(
      and(
        eq(channelRecipientsTable.channelId, BigInt(channelId)),
        ne(channelRecipientsTable.userId, BigInt(userId)),
      ),
    );
  return recipients.map((recipient) => recipient.userId.toString());
};

export const hasBlockWith = async (userId: string, otherIds: string[]) =>
  (
    await Promise.all(
      otherIds.map((otherId) => isBlockedBetween(userId, otherId)),
    )
  ).includes(true);

export const assertDmPrivacy = async (
  { type }: DmChannel,
  userId: string,
  otherIds: string[],
) => {
  if (type === ChannelType.DM && otherIds.length === 1)
    await assertCanDm(otherIds[0], userId);
};

export const canWriteInDm = async (channel: DmChannel, userId: string) => {
  const otherIds = await loadOtherRecipientIds(channel.id, userId);
  if (await hasBlockWith(userId, otherIds)) return false;

  try {
    await assertDmPrivacy(channel, userId, otherIds);
    return true;
  } catch {
    return false;
  }
};
