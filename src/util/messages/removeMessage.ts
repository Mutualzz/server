import { deleteCache, invalidateCache } from "@mutualzz/cache";
import { db, messagesTable } from "@mutualzz/database";
import { type APIChannel, isThreadChannelType } from "@mutualzz/types";
import { and, eq } from "drizzle-orm";
import { fireAndForgetAll } from "../fireAndForget";
import { emitEvent } from "../RabbitMQ";
import { recordThreadMessageDeleted } from "../threads";

export const removeMessage = async (
  channel: Pick<APIChannel, "id" | "type">,
  messageId: string,
) => {
  const removed = await db
    .delete(messagesTable)
    .where(
      and(
        eq(messagesTable.id, BigInt(messageId)),
        eq(messagesTable.channelId, BigInt(channel.id)),
      ),
    )
    .returning({ id: messagesTable.id });
  if (removed.length === 0) return false;

  fireAndForgetAll([
    ...(isThreadChannelType(channel.type)
      ? [
          {
            label: "thread:messageDeleted",
            run: () => recordThreadMessageDeleted(String(channel.id)),
          },
        ]
      : []),
    {
      label: "event:MessageDelete",
      run: () =>
        emitEvent({
          event: "MessageDelete",
          channel_id: channel.id,
          data: { id: messageId, channelId: channel.id },
        }),
    },
    {
      label: "cache:delete:message",
      run: () => deleteCache("message", messageId),
    },
    {
      label: "cache:invalidate:messages",
      run: () => invalidateCache("messages", channel.id),
    },
  ]);
  return true;
};
