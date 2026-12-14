import { deleteCache, setCache } from "@mutualzz/cache";
import {
  channelsTable,
  channelThreadMembersTable,
  channelThreadMetadataTable,
  db,
} from "@mutualzz/database";
import {
  type APIChannel,
  type APIMessageThreadSummary,
  type APIThreadMember,
  type APIThreadMetadata,
  ChannelType,
  type GatewayThreadMembersUpdatePayload,
  isThreadChannelType,
} from "@mutualzz/types";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { execNormalized, execNormalizedMany } from "./dbHelpers";
import { fireAndForgetAll } from "./fireAndForget";
import { getChannel, getChannels, publicUserColumns } from "./Helpers";
import { emitEvent } from "./RabbitMQ";

const ARCHIVE_SWEEP_BATCH = 200;

type ThreadMetadataRow = typeof channelThreadMetadataTable.$inferSelect;

export const isThreadChannel = (
  channel?: Pick<APIChannel, "type"> | null,
): channel is APIChannel => !!channel && isThreadChannelType(channel.type);

export const serializeThreadMetadata = (
  row: ThreadMetadataRow,
): APIThreadMetadata => ({
  ownerId: row.ownerId?.toString() ?? null,
  starterMessageId: row.starterMessageId?.toString() ?? null,
  archived: row.archived,
  archivedAt: row.archivedAt,
  autoArchiveMinutes: row.autoArchiveMinutes,
  locked: row.locked,
  invitable: row.invitable,
  messageCount: row.messageCount,
  memberCount: row.memberCount,
  lastActivityAt: row.lastActivityAt,
  appliedTagIds: (row.appliedTagIds ?? []).map((id) => id.toString()),
});

export const getThreadMetadataRow = async (channelId: string) =>
  (await db.query.channelThreadMetadataTable.findFirst({
    where: eq(channelThreadMetadataTable.channelId, BigInt(channelId)),
  })) ?? null;

export const isThreadMember = async (channelId: string, userId: string) =>
  !!(await db.query.channelThreadMembersTable.findFirst({
    columns: { userId: true },
    where: and(
      eq(channelThreadMembersTable.channelId, BigInt(channelId)),
      eq(channelThreadMembersTable.userId, BigInt(userId)),
    ),
  }));

export const getThreadMemberUserIds = async (channelId: string) =>
  (
    await db
      .select({ userId: channelThreadMembersTable.userId })
      .from(channelThreadMembersTable)
      .where(eq(channelThreadMembersTable.channelId, BigInt(channelId)))
  ).map((row) => row.userId.toString());

export const withThreadMetadata = (
  channel: APIChannel,
  row: ThreadMetadataRow | null,
  joined?: boolean,
): APIChannel => ({
  ...channel,
  parent: undefined,
  overwrites: undefined,
  thread: row
    ? {
        ...serializeThreadMetadata(row),
        ...(joined === undefined ? {} : { joined }),
      }
    : null,
});

export const loadThread = async (channelId: string, userId?: string) => {
  const channel = await getChannel(channelId);
  if (!isThreadChannel(channel)) return null;
  const [row, joined] = await Promise.all([
    getThreadMetadataRow(channelId),
    userId ? isThreadMember(channelId, userId) : Promise.resolve(undefined),
  ]);
  return withThreadMetadata(channel, row, joined);
};

export const hydrateThreadRows = async (
  channels: APIChannel[],
  userId?: string,
) => {
  if (channels.length === 0) return [];
  const channelIds = channels.map((channel) => BigInt(channel.id));
  const [metadataRows, memberRows] = await Promise.all([
    db
      .select()
      .from(channelThreadMetadataTable)
      .where(inArray(channelThreadMetadataTable.channelId, channelIds)),
    userId
      ? db
          .select({ channelId: channelThreadMembersTable.channelId })
          .from(channelThreadMembersTable)
          .where(
            and(
              inArray(channelThreadMembersTable.channelId, channelIds),
              eq(channelThreadMembersTable.userId, BigInt(userId)),
            ),
          )
      : Promise.resolve([]),
  ]);
  const metadataById = new Map(
    metadataRows.map((row) => [row.channelId.toString(), row]),
  );
  const joinedIds = new Set(memberRows.map((row) => row.channelId.toString()));
  return channels.map((channel) =>
    withThreadMetadata(
      channel,
      metadataById.get(String(channel.id)) ?? null,
      userId ? joinedIds.has(String(channel.id)) : undefined,
    ),
  );
};

export const summarizeThread = (
  channel: APIChannel,
  row: ThreadMetadataRow,
): APIMessageThreadSummary => ({
  id: String(channel.id),
  name: channel.name ?? "",
  type: channel.type,
  messageCount: row.messageCount,
  archived: row.archived,
  locked: row.locked,
  lastActivityAt: row.lastActivityAt,
});

export const getThreadSummariesForMessages = async (messageIds: string[]) => {
  const summaries = new Map<string, APIMessageThreadSummary>();
  if (messageIds.length === 0) return summaries;

  const rows = await db
    .select({
      metadata: channelThreadMetadataTable,
      name: channelsTable.name,
      type: channelsTable.type,
    })
    .from(channelThreadMetadataTable)
    .innerJoin(
      channelsTable,
      eq(channelsTable.id, channelThreadMetadataTable.channelId),
    )
    .where(
      inArray(
        channelThreadMetadataTable.starterMessageId,
        messageIds.map(BigInt),
      ),
    );

  for (const row of rows) {
    if (!row.metadata.starterMessageId) continue;
    summaries.set(
      row.metadata.starterMessageId.toString(),
      summarizeThread(
        {
          id: row.metadata.channelId.toString(),
          name: row.name,
          type: row.type,
        } as APIChannel,
        row.metadata,
      ),
    );
  }
  return summaries;
};

export const emitThreadUpdate = async (
  channelId: string,
  event: "ThreadCreate" | "ThreadUpdate" = "ThreadUpdate",
) => {
  const thread = await loadThread(channelId);
  if (!thread?.spaceId) return null;
  await emitEvent({ event, space_id: thread.spaceId, data: thread });
  return thread;
};

const emitThreadMembersUpdate = (
  thread: APIChannel,
  memberCount: number,
  addedUserIds: string[],
  removedUserIds: string[],
) => {
  if (!thread.spaceId || !thread.parentId) return;
  const data: GatewayThreadMembersUpdatePayload = {
    threadId: String(thread.id),
    spaceId: String(thread.spaceId),
    parentId: String(thread.parentId),
    memberCount,
    addedUserIds,
    removedUserIds,
  };
  return emitEvent({
    event: "ThreadMembersUpdate",
    space_id: thread.spaceId,
    data,
  });
};

const changeMemberCount = async (channelId: string, delta: number) => {
  const [row] = await db
    .update(channelThreadMetadataTable)
    .set({
      memberCount: sql`greatest(${channelThreadMetadataTable.memberCount} + ${delta}, 0)`,
    })
    .where(eq(channelThreadMetadataTable.channelId, BigInt(channelId)))
    .returning({ memberCount: channelThreadMetadataTable.memberCount });
  return row?.memberCount ?? 0;
};

export const addThreadMember = async (thread: APIChannel, userId: string) => {
  const inserted = await db
    .insert(channelThreadMembersTable)
    .values({ channelId: BigInt(thread.id), userId: BigInt(userId) })
    .onConflictDoNothing()
    .returning({ userId: channelThreadMembersTable.userId });
  if (inserted.length === 0) return false;

  const memberCount = await changeMemberCount(String(thread.id), 1);
  await emitThreadMembersUpdate(thread, memberCount, [userId], []);
  return true;
};

export const removeThreadMember = async (
  thread: APIChannel,
  userId: string,
) => {
  const removed = await db
    .delete(channelThreadMembersTable)
    .where(
      and(
        eq(channelThreadMembersTable.channelId, BigInt(thread.id)),
        eq(channelThreadMembersTable.userId, BigInt(userId)),
      ),
    )
    .returning({ userId: channelThreadMembersTable.userId });
  if (removed.length === 0) return false;

  const memberCount = await changeMemberCount(String(thread.id), -1);
  await emitThreadMembersUpdate(thread, memberCount, [], [userId]);
  return true;
};

export const listThreadMembers = async (channelId: string) =>
  (await execNormalizedMany<APIThreadMember>(
    db.query.channelThreadMembersTable.findMany({
      where: eq(channelThreadMembersTable.channelId, BigInt(channelId)),
      orderBy: (table, { asc }) => [asc(table.joinedAt)],
      with: { user: { columns: publicUserColumns } },
    }),
  )) ?? [];

export const recordThreadMessage = async (
  thread: APIChannel,
  authorId: string,
) => {
  const [before] = await db
    .select({ archived: channelThreadMetadataTable.archived })
    .from(channelThreadMetadataTable)
    .where(eq(channelThreadMetadataTable.channelId, BigInt(thread.id)));

  await db
    .update(channelThreadMetadataTable)
    .set({
      messageCount: sql`${channelThreadMetadataTable.messageCount} + 1`,
      lastActivityAt: new Date(),
      archived: false,
      archivedAt: null,
    })
    .where(eq(channelThreadMetadataTable.channelId, BigInt(thread.id)));

  await addThreadMember(thread, authorId);

  if (before?.archived) await emitThreadUpdate(String(thread.id));
};

export const recordThreadMessageDeleted = async (channelId: string) => {
  await db
    .update(channelThreadMetadataTable)
    .set({
      messageCount: sql`greatest(${channelThreadMetadataTable.messageCount} - 1, 0)`,
    })
    .where(eq(channelThreadMetadataTable.channelId, BigInt(channelId)));
};

export const deleteThread = async (thread: APIChannel) => {
  await db.delete(channelsTable).where(eq(channelsTable.id, BigInt(thread.id)));

  fireAndForgetAll([
    {
      label: "event:ThreadDelete",
      run: () =>
        emitEvent({
          event: "ThreadDelete",
          space_id: thread.spaceId,
          data: {
            id: String(thread.id),
            spaceId: thread.spaceId,
            parentId: thread.parentId,
            type: thread.type,
          },
        }),
    },
    {
      label: "cache:delete:thread",
      run: () => deleteCache("channel", String(thread.id)),
    },
  ]);
};

export const createThreadRows = async ({
  parent,
  name,
  type,
  ownerId,
  starterMessageId,
  autoArchiveMinutes,
  invitable,
  rateLimitPerUser,
  id,
  appliedTagIds = [],
}: {
  parent: APIChannel;
  name: string;
  type: ChannelType.PublicThread | ChannelType.PrivateThread;
  ownerId: string;
  starterMessageId?: string;
  autoArchiveMinutes: number;
  invitable: boolean;
  rateLimitPerUser: number;
  id: bigint;
  appliedTagIds?: string[];
}) => {
  const created = await db.transaction(async (tx) => {
    const [channel] = await tx
      .insert(channelsTable)
      .values({
        id,
        type,
        spaceId: parent.spaceId ? BigInt(parent.spaceId) : null,
        parentId: BigInt(parent.id),
        name,
        nsfw: parent.nsfw,
        rateLimitPerUser,
        position: 0,
      })
      .returning();

    await tx.insert(channelThreadMetadataTable).values({
      channelId: id,
      ownerId: BigInt(ownerId),
      starterMessageId: starterMessageId ? BigInt(starterMessageId) : null,
      autoArchiveMinutes,
      invitable,
      memberCount: 1,
      appliedTagIds: appliedTagIds.map(BigInt),
    });

    await tx
      .insert(channelThreadMembersTable)
      .values({ channelId: id, userId: BigInt(ownerId) });

    return channel;
  });

  const channel = await execNormalized<APIChannel>(Promise.resolve(created));
  if (channel) await setCache("channel", String(channel.id), channel);
  return channel;
};

export const archiveExpiredThreads = async () => {
  const expired = await db
    .select({ channelId: channelThreadMetadataTable.channelId })
    .from(channelThreadMetadataTable)
    .where(
      and(
        eq(channelThreadMetadataTable.archived, false),
        lt(
          sql`${channelThreadMetadataTable.lastActivityAt} + make_interval(mins => ${channelThreadMetadataTable.autoArchiveMinutes})`,
          sql`now()`,
        ),
      ),
    )
    .limit(ARCHIVE_SWEEP_BATCH);

  if (expired.length === 0) return 0;

  const archived = await db
    .update(channelThreadMetadataTable)
    .set({ archived: true, archivedAt: new Date() })
    .where(
      and(
        inArray(
          channelThreadMetadataTable.channelId,
          expired.map((row) => row.channelId),
        ),
        eq(channelThreadMetadataTable.archived, false),
      ),
    )
    .returning({ channelId: channelThreadMetadataTable.channelId });

  for (const row of archived) await emitThreadUpdate(row.channelId.toString());

  return archived.length;
};

export const loadReadyThreads = async (userId: string) => {
  const rows = await db
    .select({ channelId: channelThreadMembersTable.channelId })
    .from(channelThreadMembersTable)
    .innerJoin(
      channelThreadMetadataTable,
      eq(
        channelThreadMetadataTable.channelId,
        channelThreadMembersTable.channelId,
      ),
    )
    .where(
      and(
        eq(channelThreadMembersTable.userId, BigInt(userId)),
        eq(channelThreadMetadataTable.archived, false),
      ),
    );
  if (rows.length === 0) return [];

  const { requireChannelPermissions } = await import("./permissions/channel");
  const channels = await getChannels(
    rows.map((row) => row.channelId.toString()),
  );
  const visible: APIChannel[] = [];
  for (const channel of channels.values()) {
    if (!isThreadChannel(channel)) continue;
    const canView = await requireChannelPermissions({
      channelId: channel.id,
      userId,
      needed: ["ViewChannel", "ReadMessageHistory"],
    })
      .then(() => true)
      .catch(() => false);
    if (canView) visible.push(channel);
  }
  return hydrateThreadRows(visible, userId);
};

export const addMentionedThreadMembers = async (
  thread: APIChannel,
  senderId: string,
  mentionedUserIds: string[],
) => {
  if (thread.type !== ChannelType.PrivateThread || !thread.parentId) return;
  const candidates = [...new Set(mentionedUserIds)].filter(
    (userId) => userId !== senderId,
  );
  if (candidates.length === 0) return;

  const metadata = await getThreadMetadataRow(String(thread.id));
  if (!metadata) return;

  const { requireChannelPermissions } = await import("./permissions/channel");
  const senderPermissions = await requireChannelPermissions({
    channelId: thread.id,
    userId: senderId,
    needed: ["ViewChannel"],
  }).catch(() => null);
  if (!senderPermissions) return;
  if (
    !metadata.invitable &&
    !senderPermissions.permissions.has("ManageThreads")
  )
    return;

  for (const userId of candidates) {
    const canSeeParent = await requireChannelPermissions({
      channelId: String(thread.parentId),
      userId,
      needed: ["ViewChannel"],
    })
      .then(() => true)
      .catch(() => false);
    if (canSeeParent) await addThreadMember(thread, userId);
  }
};
