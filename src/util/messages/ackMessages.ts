import { db, readStatesTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode, ReadStateType } from "@mutualzz/types";
import {
  emitEvent,
  fireAndForgetAll,
  getChannel,
  getMember,
  isChannelRecipient,
} from "@mutualzz/util";
import { sql } from "drizzle-orm";
import { refreshWidgetsAfterRead } from "../widgetRefresh.ts";

export const ackMessages = async (
  userId: string,
  channelId: string,
  messageId: string,
) => {
  const channel = await getChannel(channelId);
  if (!channel)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

  if (channel.spaceId) {
    if (!(await getMember(channel.spaceId, userId, true)))
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "You are not a member of this space",
      );
  } else if (!(await isChannelRecipient(channel.id, userId))) {
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not part of this channel",
    );
  }

  const [updated] = await db
    .insert(readStatesTable)
    .values({
      userId: BigInt(userId),
      channelId: BigInt(channelId),
      type: ReadStateType.Messages,
      lastMessageId: BigInt(messageId),
      notificationsCursor: BigInt(messageId),
      lastAckedId: BigInt(messageId),
      mentionCount: 0,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        readStatesTable.userId,
        readStatesTable.channelId,
        readStatesTable.type,
      ],
      set: {
        lastMessageId: BigInt(messageId),
        notificationsCursor: sql`GREATEST(read_states."notificationsCursor", EXCLUDED."notificationsCursor")`,
        lastAckedId: sql`GREATEST(read_states."lastAckedId", EXCLUDED."lastAckedId")`,
        mentionCount: sql`CASE WHEN EXCLUDED."lastAckedId" >= COALESCE(read_states."lastMentionMessageId", 0) THEN 0 ELSE read_states."mentionCount" END`,
        updatedAt: new Date(),
      },
    })
    .returning({ mentionCount: readStatesTable.mentionCount });

  fireAndForgetAll([
    {
      label: "event:MessageAck",
      run: () =>
        emitEvent({
          event: "MessageAck",
          user_id: userId,
          data: {
            channelId,
            lastMessageId: messageId,
            notificationCursor: messageId,
            lastAckedId: messageId,
            mentionCount: updated?.mentionCount ?? 0,
            type: ReadStateType.Messages,
          },
        }),
    },
    {
      label: "push:widgets",
      run: () => refreshWidgetsAfterRead(userId, channel.spaceId),
    },
  ]);
};
