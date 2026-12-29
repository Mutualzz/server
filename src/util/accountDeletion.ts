import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  allowLongStatements,
  applicationBotsTable,
  applicationsTable,
  bridgesTable,
  channelsTable,
  childSafetyIncidentsTable,
  db,
  deletedAccountRecordsTable,
  expressionsTable,
  messagesTable,
  postCommentsTable,
  postsTable,
  reportsTable,
  spacesTable,
  staffActionsTable,
  themesTable,
  usersTable,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { handOverAuthoredCosmetics } from "./cosmetics.ts";
import { handOverAuthoredThemes, handOverSpaceThemes } from "./themeSharing.ts";
import type { StaffActionType } from "@mutualzz/types";
import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { fireAndForget } from "./fireAndForget.ts";
import { clearTypingEmojisLater } from "./typingEmojiCleanup.ts";
import { emitEvent } from "./RabbitMQ.ts";
import { Snowflake } from "./Snowflake.ts";
import { deleteStoragePrefix } from "./storage.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export const ACCOUNT_DELETION_GRACE_MS = 14 * DAY_MS;
export const DELETED_ACCOUNT_RECORD_TTL_MS = 365 * DAY_MS;

const PURGE_BATCH_SIZE = 10;

const logger = new Logger({ tag: "AccountDeletion" });

interface StaffAudit {
  actorId: bigint;
  reason: string;
}

interface HardDeleteUserOptions {
  userId: bigint;
  staffAudit?: StaffAudit;
}

const hasAttachments = (attachmentsColumn: AnyPgColumn) =>
  sql`${attachmentsColumn} <> '[]'::jsonb`;

const collectStoragePrefixes = async (
  userId: bigint,
  ownedSpaceIds: bigint[],
) => {
  const prefixes = new Set<string>([
    `avatars/${userId}/`,
    `banners/${userId}/`,
    `profiles/${userId}/`,
    `cosmetics/${userId}/`,
  ]);

  const [posts, themes, expressions] = await Promise.all([
    db
      .select({ id: postsTable.id })
      .from(postsTable)
      .where(
        and(
          eq(postsTable.authorId, userId),
          hasAttachments(postsTable.attachments),
        ),
      ),
    db
      .select({ id: themesTable.id })
      .from(themesTable)
      .where(eq(themesTable.authorId, userId)),
    db
      .select({ id: expressionsTable.id })
      .from(expressionsTable)
      .where(
        ownedSpaceIds.length > 0
          ? or(
              eq(expressionsTable.authorId, userId),
              inArray(expressionsTable.spaceId, ownedSpaceIds),
            )
          : eq(expressionsTable.authorId, userId),
      ),
  ]);

  for (const post of posts) prefixes.add(`attachments/${post.id}/`);
  for (const theme of themes) prefixes.add(`themes/${theme.id}/`);
  for (const expression of expressions)
    prefixes.add(`expressions/${expression.id}/`);

  if (ownedSpaceIds.length === 0) return prefixes;

  for (const spaceId of ownedSpaceIds) {
    prefixes.add(`icons/spaces/${spaceId}/`);
    prefixes.add(`banners/spaces/${spaceId}/`);
    prefixes.add(`invite-backgrounds/spaces/${spaceId}/`);
  }

  const channels = await db
    .select({ id: channelsTable.id })
    .from(channelsTable)
    .where(inArray(channelsTable.spaceId, ownedSpaceIds));

  const channelIds = channels.map((channel) => channel.id);
  for (const channelId of channelIds)
    prefixes.add(`icons/channels/${channelId}/`);

  if (channelIds.length === 0) return prefixes;

  const messagesWithAttachments = await db
    .select({ id: messagesTable.id })
    .from(messagesTable)
    .where(
      and(
        inArray(messagesTable.channelId, channelIds),
        hasAttachments(messagesTable.attachments),
      ),
    );

  for (const message of messagesWithAttachments)
    prefixes.add(`attachments/${message.id}/`);

  return prefixes;
};

export const hardDeleteUser = async ({
  userId,
  staffAudit,
}: HardDeleteUserOptions) => {
  const user = await db.query.usersTable.findFirst({
    columns: { id: true, username: true, email: true, createdAt: true },
    where: eq(usersTable.id, userId),
  });

  if (!user) return false;

  const childSafetyIncident =
    await db.query.childSafetyIncidentsTable.findFirst({
      columns: { id: true },
      where: eq(childSafetyIncidentsTable.userId, userId),
    });
  if (childSafetyIncident) {
    logger.warn(
      `Refusing to delete ${userId}: child-safety incident ${childSafetyIncident.id}`,
    );
    return false;
  }

  const ownedBots = await db
    .select({ id: applicationBotsTable.applicationId })
    .from(applicationBotsTable)
    .innerJoin(
      applicationsTable,
      eq(applicationsTable.id, applicationBotsTable.applicationId),
    )
    .where(eq(applicationsTable.ownerId, userId));

  for (const bot of ownedBots) await hardDeleteUser({ userId: bot.id });

  const ownedSpaces = await db
    .select({ id: spacesTable.id })
    .from(spacesTable)
    .where(eq(spacesTable.ownerId, userId));

  const ownedSpaceIds = ownedSpaces.map((space) => space.id);

  await handOverAuthoredThemes(userId);
  await handOverAuthoredCosmetics(userId);
  await handOverSpaceThemes(ownedSpaceIds, { skipAuthorId: userId });

  const storagePrefixes = await collectStoragePrefixes(userId, ownedSpaceIds);
  const authoredSpaceExpressions = await db
    .select({ id: expressionsTable.id })
    .from(expressionsTable)
    .where(
      and(
        eq(expressionsTable.authorId, userId),
        isNotNull(expressionsTable.spaceId),
      ),
    );

  await db.transaction(async (tx) => {
    await allowLongStatements(tx);

    if (ownedSpaceIds.length > 0) {
      await tx
        .delete(spacesTable)
        .where(inArray(spacesTable.id, ownedSpaceIds));
    }

    await tx
      .update(bridgesTable)
      .set({
        createdById: sql`(select ${spacesTable.ownerId} from ${spacesTable} where ${spacesTable.id} = ${bridgesTable.spaceId})`,
      })
      .where(eq(bridgesTable.createdById, userId));

    const deletedAt = new Date();

    await tx
      .insert(deletedAccountRecordsTable)
      .values({
        userId: user.id,
        username: user.username,
        email: user.email,
        accountCreatedAt: user.createdAt,
        deletedAt,
        expiresAt: new Date(
          deletedAt.getTime() + DELETED_ACCOUNT_RECORD_TTL_MS,
        ),
      })
      .onConflictDoNothing();

    if (staffAudit) {
      await tx.insert(staffActionsTable).values({
        id: BigInt(Snowflake.generate()),
        actorId: staffAudit.actorId,
        targetId: user.id,
        action: "user.hard_delete" satisfies StaffActionType,
        reason: staffAudit.reason,
      });
    }

    await tx.delete(usersTable).where(eq(usersTable.id, user.id));
  });

  const userIdString = user.id.toString();

  await Promise.all([
    deleteCache("authUser", userIdString),
    deleteCache("user", userIdString),
  ]);

  for (const expression of authoredSpaceExpressions)
    clearTypingEmojisLater({ expressionId: expression.id.toString() });

  for (const spaceId of ownedSpaceIds) {
    const spaceIdString = spaceId.toString();

    void deleteCache("space", spaceIdString);
    clearTypingEmojisLater({ spaceId: spaceIdString });
    void deleteCache("spaceMembers", spaceIdString);
    void invalidateCache("spaceHydrated", spaceIdString);

    fireAndForget(
      () =>
        emitEvent({
          event: "SpaceDelete",
          space_id: spaceIdString,
          data: { id: spaceIdString },
        }),
      { label: "event:SpaceDelete (hardDeleteUser)" },
    );
  }

  fireAndForget(
    () =>
      emitEvent({
        event: "UserForceLogout",
        user_id: userIdString,
        data: {},
      }),
    { label: "event:UserForceLogout (hardDeleteUser)" },
  );

  fireAndForget(
    async () => {
      for (const prefix of storagePrefixes)
        await deleteStoragePrefix(prefix).catch((error: unknown) => {
          logger.error(`Failed to delete files in ${prefix}`, error);
        });
    },
    { label: "s3:delete-user-files (hardDeleteUser)" },
  );

  return true;
};

const hasPendingReport = sql`exists (
  select 1 from ${reportsTable}
  where ${reportsTable.status} = 'pending'
  and (
    (${reportsTable.targetType} = 'user' and ${reportsTable.targetId} = ${usersTable.id})
    or (${reportsTable.targetType} = 'message' and ${reportsTable.targetId} in (select ${messagesTable.id} from ${messagesTable} where ${messagesTable.authorId} = ${usersTable.id}))
    or (${reportsTable.targetType} = 'post' and ${reportsTable.targetId} in (select ${postsTable.id} from ${postsTable} where ${postsTable.authorId} = ${usersTable.id}))
    or (${reportsTable.targetType} = 'comment' and ${reportsTable.targetId} in (select ${postCommentsTable.id} from ${postCommentsTable} where ${postCommentsTable.authorId} = ${usersTable.id}))
    or (${reportsTable.targetType} = 'space' and ${reportsTable.targetId} in (select ${spacesTable.id} from ${spacesTable} where ${spacesTable.ownerId} = ${usersTable.id}))
  )
)`;

export const userHasPendingReport = async (userId: bigint) => {
  const [reported] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(and(eq(usersTable.id, userId), hasPendingReport))
    .limit(1);
  return reported !== undefined;
};

export const purgeScheduledAccountDeletions = async () => {
  const graceCutoff = new Date(Date.now() - ACCOUNT_DELETION_GRACE_MS);

  const dueUsers = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(
        isNotNull(usersTable.deletionScheduledAt),
        lt(usersTable.deletionScheduledAt, graceCutoff),
        sql`not ${hasPendingReport}`,
        sql`not exists (select 1 from ${childSafetyIncidentsTable} where ${childSafetyIncidentsTable.userId} = ${usersTable.id})`,
      ),
    )
    .limit(PURGE_BATCH_SIZE);

  let purgedCount = 0;

  for (const dueUser of dueUsers) {
    try {
      if (await hardDeleteUser({ userId: dueUser.id })) purgedCount++;
    } catch (error) {
      logger.error(`Failed to purge account ${dueUser.id}`, error);
    }
  }

  return purgedCount;
};

export const deleteExpiredAccountRecords = async () => {
  const removed = await db
    .delete(deletedAccountRecordsTable)
    .where(lt(deletedAccountRecordsTable.expiresAt, new Date()))
    .returning({ userId: deletedAccountRecordsTable.userId });

  return removed.length;
};
