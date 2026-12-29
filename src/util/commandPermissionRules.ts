import {
  applicationCommandPermissionsTable,
  channelsTable,
  db,
  rolesTable,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  type APICommandPermission,
  type APICommandPermissions,
  ChannelType,
  CommandPermissionType,
  isThreadChannelType,
  type Snowflake,
} from "@mutualzz/types";
import { and, eq, inArray, isNull } from "drizzle-orm";

export const loadCommandPermissions = async (
  spaceId: Snowflake,
  applicationId?: Snowflake,
) => {
  const rows = await db
    .select()
    .from(applicationCommandPermissionsTable)
    .where(
      and(
        eq(applicationCommandPermissionsTable.spaceId, BigInt(spaceId)),
        applicationId
          ? eq(
              applicationCommandPermissionsTable.applicationId,
              BigInt(applicationId),
            )
          : undefined,
      ),
    );

  const byApplication = new Map<Snowflake, APICommandPermissions[]>();
  for (const row of rows) {
    const rowApplicationId = row.applicationId.toString();
    const commandId = row.commandId?.toString() ?? null;
    const rules = byApplication.get(rowApplicationId) ?? [];
    byApplication.set(rowApplicationId, rules);

    let rule = rules.find((entry) => entry.commandId === commandId);
    if (!rule) {
      rule = { commandId, permissions: [] };
      rules.push(rule);
    }
    rule.permissions.push({
      targetId: row.targetId.toString(),
      type: row.type,
      allow: row.allow,
    });
  }
  return byApplication;
};

export const keepExistingTargets = async (
  spaceId: Snowflake,
  permissions: APICommandPermission[],
) => {
  const idsOf = (type: CommandPermissionType) => [
    ...new Set(
      permissions
        .filter((permission) => permission.type === type)
        .map(({ targetId }) => BigInt(targetId)),
    ),
  ];
  const roleIds = idsOf(CommandPermissionType.Role);
  const memberIds = idsOf(CommandPermissionType.Member);
  const channelIds = idsOf(CommandPermissionType.Channel);

  const [roles, members, channels] = await Promise.all([
    roleIds.length > 0
      ? db
          .select({ id: rolesTable.id })
          .from(rolesTable)
          .where(
            and(
              eq(rolesTable.spaceId, BigInt(spaceId)),
              inArray(rolesTable.id, roleIds),
            ),
          )
      : [],
    memberIds.length > 0
      ? db
          .select({ id: spaceMembersTable.userId })
          .from(spaceMembersTable)
          .where(
            and(
              eq(spaceMembersTable.spaceId, BigInt(spaceId)),
              inArray(spaceMembersTable.userId, memberIds),
            ),
          )
      : [],
    channelIds.length > 0
      ? db
          .select({ id: channelsTable.id, type: channelsTable.type })
          .from(channelsTable)
          .where(
            and(
              eq(channelsTable.spaceId, BigInt(spaceId)),
              inArray(channelsTable.id, channelIds),
            ),
          )
      : [],
  ]);

  const existing = {
    [CommandPermissionType.Role]: new Set(roles.map(({ id }) => id.toString())),
    [CommandPermissionType.Member]: new Set(
      members.map(({ id }) => id.toString()),
    ),
    [CommandPermissionType.Channel]: new Set([
      spaceId,
      ...channels
        .filter(
          ({ type }) =>
            type !== ChannelType.Category && !isThreadChannelType(type),
        )
        .map(({ id }) => id.toString()),
    ]),
  };

  return permissions.filter(({ type, targetId }) =>
    existing[type].has(targetId),
  );
};

export const replaceCommandPermissions = (
  spaceId: Snowflake,
  applicationId: Snowflake,
  commandId: Snowflake | null,
  permissions: APICommandPermission[],
) =>
  db.transaction(async (transaction) => {
    await transaction
      .delete(applicationCommandPermissionsTable)
      .where(
        and(
          eq(applicationCommandPermissionsTable.spaceId, BigInt(spaceId)),
          eq(
            applicationCommandPermissionsTable.applicationId,
            BigInt(applicationId),
          ),
          commandId
            ? eq(
                applicationCommandPermissionsTable.commandId,
                BigInt(commandId),
              )
            : isNull(applicationCommandPermissionsTable.commandId),
        ),
      );
    if (permissions.length === 0) return;

    await transaction
      .insert(applicationCommandPermissionsTable)
      .values(
        permissions.map(({ targetId, type, allow }) => ({
          spaceId: BigInt(spaceId),
          applicationId: BigInt(applicationId),
          commandId: commandId ? BigInt(commandId) : null,
          type,
          targetId: BigInt(targetId),
          allow,
        })),
      )
      .onConflictDoNothing();
  });
