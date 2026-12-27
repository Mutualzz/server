import { hasSystemChannelFlag } from "@mutualzz/bitfield";
import { invalidateCache, setCache } from "@mutualzz/cache";
import { db, messagesTable, spacesTable } from "@mutualzz/database";
import type { APIMessage, APISpace, APIUser } from "@mutualzz/types";
import { ChannelType, MessageType } from "@mutualzz/types";
import { and, eq, inArray } from "drizzle-orm";
import {
  attachSpaceTheme,
  emitEvent,
  execNormalized,
  getChannel,
  hydrateMessagesForResponse,
  setChannelLastMessageId,
  Snowflake,
} from "@mutualzz/util";

export const firstTextChannelId = <
  ChannelRow extends {
    id: bigint | string;
    type: number;
    position?: number | null;
    parentId?: bigint | string | null;
  },
>(
  channels: ChannelRow[],
  categoryPositions: Map<string, number> = new Map(),
) => {
  const textChannels = channels.filter(
    (channel) => channel.type === ChannelType.Text,
  );
  const sortKey = (channel: ChannelRow) => [
    channel.parentId == null
      ? -1
      : (categoryPositions.get(String(channel.parentId)) ?? 0),
    channel.position ?? 0,
  ];
  const [firstChannel] = textChannels.sort((left, right) => {
    const [leftCategory, leftPosition] = sortKey(left);
    const [rightCategory, rightPosition] = sortKey(right);
    return leftCategory - rightCategory || leftPosition - rightPosition;
  });
  return firstChannel ? BigInt(firstChannel.id) : null;
};

export async function postMemberJoinMessage(space: APISpace, author: APIUser) {
  if (!space.systemChannelId) return;
  if (
    hasSystemChannelFlag(space.systemChannelFlags, "SuppressJoinNotifications")
  )
    return;

  const channel = await getChannel(space.systemChannelId);
  if (
    !channel ||
    channel.type !== ChannelType.Text ||
    String(channel.spaceId) !== String(space.id)
  )
    return;

  const inserted = await execNormalized<APIMessage>(
    db
      .insert(messagesTable)
      .values({
        id: BigInt(Snowflake.generate()),
        type: MessageType.MemberJoin,
        authorId: BigInt(author.id),
        channelId: BigInt(channel.id),
        spaceId: BigInt(space.id),
        content: null,
      })
      .returning()
      .then((rows) => rows[0]),
  );

  if (!inserted) return;

  const [hydrated] = await hydrateMessagesForResponse(
    [{ ...inserted, channel, author }],
    author.id,
  );

  await emitEvent({
    event: "MessageCreate",
    channel_id: channel.id,
    data: hydrated,
  });

  await setChannelLastMessageId(channel.id, hydrated.id);
  await invalidateCache("messages", channel.id);
}

export async function clearDeletedSystemChannel(
  spaceId: string,
  deletedChannelIds: string[],
) {
  if (deletedChannelIds.length === 0) return;
  const deletedIds = deletedChannelIds.map((channelId) => BigInt(channelId));

  const clearColumn = (column: "systemChannelId" | "rulesChannelId") =>
    execNormalized<APISpace | null>(
      db
        .update(spacesTable)
        .set({ [column]: null })
        .where(
          and(
            eq(spacesTable.id, BigInt(spaceId)),
            inArray(spacesTable[column], deletedIds),
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? null),
    );

  const clearedSystem = await clearColumn("systemChannelId");
  const clearedRules = await clearColumn("rulesChannelId");
  const updatedSpace = clearedRules ?? clearedSystem;

  if (!updatedSpace) return;

  await setCache("space", updatedSpace.id, updatedSpace);
  await invalidateCache("spaceHydrated", updatedSpace.id);

  await emitEvent({
    event: "SpaceUpdate",
    space_id: updatedSpace.id,
    data: await attachSpaceTheme(updatedSpace),
  });
}
