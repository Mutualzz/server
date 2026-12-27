import { db, pushTokensTable, spaceMembersTable } from "@mutualzz/database";
import { readStatesTable } from "@mutualzz/database/schemas/ReadState";
import { spaceMemberNotificationSettingsTable } from "@mutualzz/database/schemas/spaces/SpaceMemberNotificationSettings";
import { BitField, readStateFlags } from "@mutualzz/bitfield";
import {
  type APIReadState,
  type APISpaceNotificationSettings,
  DEFAULT_NOTIFICATION_LEVEL,
  NotificationLevel,
  type NotificationSuppressOptions,
  computeMutedUntilDuration,
  isNotificationMuteActive,
  resolveEffectiveNotificationLevel,
  ReadStateType,
  type ChannelType,
} from "@mutualzz/types";
import { and, eq, ne, sql } from "drizzle-orm";
import { bigintArray } from "./bigintArray.ts";
import { getSpace } from "./Helpers.ts";
import {
  getChannelFollowTarget,
  getHiddenChannelUserIds,
} from "./channelFollows.ts";

export function serializeReadState(row: {
  channelId: bigint;
  lastMessageId: bigint | null;
  lastAckedId: bigint | null;
  notificationsCursor: bigint | null;
  mentionCount: number;
  badgeCount: number;
  lastPinTimestamp: Date | null;
  flags: bigint;
  type: number;
  notificationLevel: number | null;
  mutedUntil: Date | null;
}): APIReadState {
  return {
    id: row.channelId.toString(),
    lastMessageId: row.lastMessageId?.toString() ?? null,
    lastAckedId: row.lastAckedId?.toString() ?? null,
    notificationsCursor: row.notificationsCursor?.toString() ?? null,
    mentionCount: row.mentionCount,
    badgeCount: row.badgeCount,
    lastPinTimestamp: row.lastPinTimestamp,
    flags: row.flags,
    type: row.type,
    notificationLevel:
      row.notificationLevel == null ? null : row.notificationLevel,
    mutedUntil: row.mutedUntil,
  };
}

export function serializeSpaceNotificationSettings(row: {
  spaceId: bigint;
  level: number | null;
  mutedUntil: Date | null;
  suppressEveryone: boolean;
  suppressRoles: boolean;
}): APISpaceNotificationSettings {
  return {
    spaceId: row.spaceId.toString(),
    level: row.level,
    mutedUntil: row.mutedUntil,
    suppressEveryone: row.suppressEveryone,
    suppressRoles: row.suppressRoles,
  };
}

export async function getSpaceNotificationSettings(
  userId: string,
  spaceId: string,
): Promise<APISpaceNotificationSettings> {
  const row = await db.query.spaceMemberNotificationSettingsTable.findFirst({
    where: and(
      eq(spaceMemberNotificationSettingsTable.userId, BigInt(userId)),
      eq(spaceMemberNotificationSettingsTable.spaceId, BigInt(spaceId)),
    ),
  });

  if (!row) {
    return {
      spaceId,
      level: null,
      mutedUntil: null,
      suppressEveryone: false,
      suppressRoles: false,
    };
  }

  return serializeSpaceNotificationSettings(row);
}

export async function getSpaceNotificationSettingsForUser(
  userId: string,
): Promise<APISpaceNotificationSettings[]> {
  const rows = await db
    .select()
    .from(spaceMemberNotificationSettingsTable)
    .where(eq(spaceMemberNotificationSettingsTable.userId, BigInt(userId)));

  return rows.map(serializeSpaceNotificationSettings);
}

export async function upsertSpaceNotificationSettings(
  userId: string,
  spaceId: string,
  patch: Partial<{
    level: NotificationLevel;
    mutedUntil: Date | null;
    suppressEveryone: boolean;
    suppressRoles: boolean;
  }>,
): Promise<APISpaceNotificationSettings> {
  const existing =
    await db.query.spaceMemberNotificationSettingsTable.findFirst({
      where: and(
        eq(spaceMemberNotificationSettingsTable.userId, BigInt(userId)),
        eq(spaceMemberNotificationSettingsTable.spaceId, BigInt(spaceId)),
      ),
    });

  const [row] = await db
    .insert(spaceMemberNotificationSettingsTable)
    .values({
      userId: BigInt(userId),
      spaceId: BigInt(spaceId),
      level: patch.level ?? existing?.level ?? null,
      mutedUntil:
        patch.mutedUntil !== undefined
          ? patch.mutedUntil
          : (existing?.mutedUntil ?? null),
      suppressEveryone:
        patch.suppressEveryone ?? existing?.suppressEveryone ?? false,
      suppressRoles: patch.suppressRoles ?? existing?.suppressRoles ?? false,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        spaceMemberNotificationSettingsTable.userId,
        spaceMemberNotificationSettingsTable.spaceId,
      ],
      set: {
        ...(patch.level !== undefined ? { level: patch.level } : {}),
        ...(patch.mutedUntil !== undefined
          ? { mutedUntil: patch.mutedUntil }
          : {}),
        ...(patch.suppressEveryone !== undefined
          ? { suppressEveryone: patch.suppressEveryone }
          : {}),
        ...(patch.suppressRoles !== undefined
          ? { suppressRoles: patch.suppressRoles }
          : {}),
        updatedAt: new Date(),
      },
    })
    .returning();

  return serializeSpaceNotificationSettings(row);
}

interface ResolvedChannelNotification {
  level: NotificationLevel;
  suppress: NotificationSuppressOptions;
  hidden: boolean;
}

export async function resolveChannelNotificationsForUsers(
  userIds: string[],
  channelId: string,
  spaceId: string | null | undefined,
  channel?: { type: ChannelType; parentId?: string | null },
): Promise<Map<string, ResolvedChannelNotification>> {
  const resolved = new Map<string, ResolvedChannelNotification>();
  if (userIds.length === 0) return resolved;

  const ids = bigintArray(userIds);

  const hiddenUserIdsPromise =
    spaceId && channel
      ? getChannelFollowTarget({ id: channelId, ...channel }).then((target) =>
          getHiddenChannelUserIds(
            userIds,
            spaceId,
            target.channelId,
            target.parentId,
          ),
        )
      : Promise.resolve(new Set<string>());

  const [readStateRows, spaceSettingRows, space, hiddenUserIds] =
    await Promise.all([
      db
        .select({
          userId: readStatesTable.userId,
          notificationLevel: readStatesTable.notificationLevel,
          mutedUntil: readStatesTable.mutedUntil,
        })
        .from(readStatesTable)
        .where(
          and(
            eq(readStatesTable.channelId, BigInt(channelId)),
            eq(readStatesTable.type, ReadStateType.Messages),
            sql`${readStatesTable.userId} = ANY(${ids})`,
          ),
        ),
      spaceId
        ? db
            .select()
            .from(spaceMemberNotificationSettingsTable)
            .where(
              and(
                eq(
                  spaceMemberNotificationSettingsTable.spaceId,
                  BigInt(spaceId),
                ),
                sql`${spaceMemberNotificationSettingsTable.userId} = ANY(${ids})`,
              ),
            )
        : [],
      spaceId ? getSpace(spaceId) : null,
      hiddenUserIdsPromise,
    ]);

  const readStates = new Map(
    readStateRows.map((row) => [row.userId.toString(), row]),
  );
  const spaceSettings = new Map(
    spaceSettingRows.map((row) => [row.userId.toString(), row]),
  );

  for (const userId of userIds) {
    const readState = readStates.get(userId);
    const settings = spaceSettings.get(userId);

    resolved.set(userId, {
      level: resolveEffectiveNotificationLevel({
        spaceLevel: settings?.level ?? null,
        spaceDefaultLevel: spaceId
          ? (space?.defaultNotificationLevel ?? null)
          : NotificationLevel.All,
        spaceMutedUntil: settings?.mutedUntil ?? null,
        channelLevel: readState?.notificationLevel ?? null,
        channelMutedUntil: readState?.mutedUntil ?? null,
      }),
      suppress: {
        suppressEveryone: settings?.suppressEveryone ?? false,
        suppressRoles: settings?.suppressRoles ?? false,
      },
      hidden: hiddenUserIds.has(userId),
    });
  }

  return resolved;
}

export async function getAllMessagePushRecipientIds(
  spaceId: string,
  channelId: string,
  authorId: string,
): Promise<string[]> {
  const space = await getSpace(spaceId);
  const spaceDefaultLevel =
    space?.defaultNotificationLevel ?? DEFAULT_NOTIFICATION_LEVEL;

  const rows = await db
    .selectDistinct({
      userId: spaceMembersTable.userId,
      channelLevel: readStatesTable.notificationLevel,
      channelMutedUntil: readStatesTable.mutedUntil,
      spaceLevel: spaceMemberNotificationSettingsTable.level,
      spaceMutedUntil: spaceMemberNotificationSettingsTable.mutedUntil,
    })
    .from(spaceMembersTable)
    .innerJoin(
      pushTokensTable,
      eq(pushTokensTable.userId, spaceMembersTable.userId),
    )
    .leftJoin(
      readStatesTable,
      and(
        eq(readStatesTable.userId, spaceMembersTable.userId),
        eq(readStatesTable.channelId, BigInt(channelId)),
        eq(readStatesTable.type, ReadStateType.Messages),
      ),
    )
    .leftJoin(
      spaceMemberNotificationSettingsTable,
      and(
        eq(
          spaceMemberNotificationSettingsTable.userId,
          spaceMembersTable.userId,
        ),
        eq(
          spaceMemberNotificationSettingsTable.spaceId,
          spaceMembersTable.spaceId,
        ),
      ),
    )
    .where(
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        ne(spaceMembersTable.userId, BigInt(authorId)),
        sql`coalesce(${readStatesTable.notificationLevel}, ${spaceMemberNotificationSettingsTable.level}, ${spaceDefaultLevel}) = ${NotificationLevel.All}`,
      ),
    );

  return rows
    .filter(
      (row) =>
        resolveEffectiveNotificationLevel({ ...row, spaceDefaultLevel }) ===
        NotificationLevel.All,
    )
    .map((row) => row.userId.toString());
}

export { computeMutedUntilDuration, isNotificationMuteActive };
