import {
  type APICommandPermission,
  type APICommandPermissions,
  CommandPermissionType,
  type Snowflake,
} from "@mutualzz/types";

interface CommandUse {
  rules: APICommandPermissions[];
  commandId: Snowflake;
  spaceId: Snowflake;
  channelId: Snowflake;
  userId: Snowflake;
  roleIds: Snowflake[];
  hasDefaultPermissions: boolean;
}

const findRule = (
  permissions: APICommandPermission[],
  type: CommandPermissionType,
  targetId: Snowflake,
) =>
  permissions.find(
    (permission) =>
      permission.type === type && permission.targetId === targetId,
  )?.allow;

const memberRule = (
  permissions: APICommandPermission[],
  { spaceId, userId, roleIds }: CommandUse,
) => {
  const ownRule = findRule(permissions, CommandPermissionType.Member, userId);
  if (ownRule !== undefined) return ownRule;

  const roleRules = roleIds
    .filter((roleId) => roleId !== spaceId)
    .map((roleId) => findRule(permissions, CommandPermissionType.Role, roleId))
    .filter((allow) => allow !== undefined);
  if (roleRules.length > 0) return roleRules.includes(true);

  return findRule(permissions, CommandPermissionType.Role, spaceId);
};

const channelRule = (
  permissions: APICommandPermission[],
  { spaceId, channelId }: CommandUse,
) =>
  findRule(permissions, CommandPermissionType.Channel, channelId) ??
  findRule(permissions, CommandPermissionType.Channel, spaceId);

export const isCommandAllowed = (use: CommandUse) => {
  const permissionsOf = (commandId: Snowflake | null) =>
    use.rules.find((rule) => rule.commandId === commandId)?.permissions ?? [];
  const commandPermissions = permissionsOf(use.commandId);
  const botPermissions = permissionsOf(null);

  const allowedInChannel =
    channelRule(commandPermissions, use) ??
    channelRule(botPermissions, use) ??
    true;
  if (!allowedInChannel) return false;

  return (
    memberRule(commandPermissions, use) ??
    (memberRule(botPermissions, use) !== false && use.hasDefaultPermissions)
  );
};
