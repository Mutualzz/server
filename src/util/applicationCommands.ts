import {
  hasAll,
  type PermissionFlag,
  permissionFlags,
} from "@mutualzz/bitfield";
import {
  applicationCommandsTable,
  db,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APIApplicationCommand,
  type APIChannelCommands,
  type APIUser,
  type CommandLocale,
  isThreadChannelType,
} from "@mutualzz/types";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { localizeCommand } from "./commandLocalizations";
import { loadCommandPermissions } from "./commandPermissionRules";
import { isCommandAllowed } from "./commandPermissions";
import { getMemberRoles, getUser } from "./Helpers";
import { isNsfwChannelId } from "./nsfw";
import { requireChannelPermissions } from "./permissions";

type CommandRow = typeof applicationCommandsTable.$inferSelect;

const COMMAND_PERMISSIONS: PermissionFlag[] = [
  "ViewChannel",
  "SendMessages",
  "UseApplicationCommands",
];

export const toAPICommand = (command: CommandRow): APIApplicationCommand => ({
  id: command.id.toString(),
  applicationId: command.applicationId.toString(),
  spaceId: command.spaceId?.toString() ?? null,
  type: command.type,
  name: command.name,
  nameLocalizations: command.nameLocalizations,
  description: command.description,
  descriptionLocalizations: command.descriptionLocalizations,
  options: command.options,
  defaultPermissions: command.defaultPermissions.toString(),
  nsfw: command.nsfw,
  confirm: command.confirm,
  cooldown: command.cooldown,
});

export const loadSpaceCommands = async (
  spaceId: string,
  applicationId?: string,
) => {
  const rows = await db
    .select({ command: applicationCommandsTable })
    .from(applicationCommandsTable)
    .innerJoin(
      spaceMembersTable,
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, applicationCommandsTable.applicationId),
      ),
    )
    .where(
      and(
        or(
          isNull(applicationCommandsTable.spaceId),
          eq(applicationCommandsTable.spaceId, BigInt(spaceId)),
        ),
        applicationId
          ? eq(applicationCommandsTable.applicationId, BigInt(applicationId))
          : undefined,
      ),
    )
    .orderBy(
      asc(applicationCommandsTable.name),
      asc(applicationCommandsTable.spaceId),
    );

  const commands = new Map<string, CommandRow>();
  for (const { command } of rows) {
    const key = `${command.applicationId}:${command.type}:${command.name}`;
    if (!commands.has(key)) commands.set(key, command);
  }
  return [...commands.values()];
};

export const canBotViewChannel = async (botId: string, channelId: string) => {
  try {
    await requireChannelPermissions({
      channelId,
      userId: botId,
      needed: ["ViewChannel"],
    });
    return true;
  } catch {
    return false;
  }
};

const loadVisibleBots = async (botIds: string[], channelId: string) => {
  const bots = await Promise.all(
    botIds.map(async (botId) =>
      (await canBotViewChannel(botId, channelId)) ? getUser(botId) : null,
    ),
  );
  return bots.filter((bot): bot is APIUser => bot !== null);
};

const hideNsfwCommands = async (commands: CommandRow[], channelId: string) =>
  commands.some((command) => command.nsfw) &&
  !(await isNsfwChannelId(channelId))
    ? commands.filter((command) => !command.nsfw)
    : commands;

const loadUsableCommands = async (channelId: string, userId: string) => {
  const place = await requireChannelPermissions({
    channelId,
    userId,
    needed: COMMAND_PERMISSIONS,
  });

  const { space, channel } = place;
  const bits = place.permissions.bits;
  const spaceCommands = await hideNsfwCommands(
    await loadSpaceCommands(space.id),
    channelId,
  );
  if (spaceCommands.length === 0 || hasAll(bits, permissionFlags.Administrator))
    return { ...place, commands: spaceCommands };

  const [rules, memberRoles] = await Promise.all([
    loadCommandPermissions(space.id),
    getMemberRoles(space.id, userId),
  ]);
  const ruleChannelId =
    isThreadChannelType(channel.type) && channel.parentId
      ? channel.parentId
      : channel.id;

  const commands = spaceCommands.filter((command) =>
    isCommandAllowed({
      rules: rules.get(command.applicationId.toString()) ?? [],
      commandId: command.id.toString(),
      spaceId: String(space.id),
      channelId: String(ruleChannelId),
      userId,
      roleIds: memberRoles.map((role) => String(role.id)),
      hasDefaultPermissions: hasAll(bits, command.defaultPermissions),
    }),
  );

  return { ...place, commands };
};

export const listChannelCommands = async (
  channelId: string,
  userId: string,
  locale?: CommandLocale,
): Promise<APIChannelCommands> => {
  const { commands } = await loadUsableCommands(channelId, userId);
  const usable = commands.map(toAPICommand);

  const botIds = [...new Set(usable.map((command) => command.applicationId))];
  const bots = await loadVisibleBots(botIds, channelId);
  const visibleBotIds = new Set(bots.map((bot) => bot.id));

  return {
    commands: usable
      .filter((command) => visibleBotIds.has(command.applicationId))
      .map((command) => localizeCommand(command, locale)),
    bots,
  };
};

export const requireUsableCommand = async (
  channelId: string,
  userId: string,
  commandId: string,
) => {
  const { commands, ...place } = await loadUsableCommands(channelId, userId);
  const command = commands.find(({ id }) => id === BigInt(commandId));

  if (
    !command ||
    !(await canBotViewChannel(command.applicationId.toString(), channelId))
  )
    throw new HttpException(HttpStatusCode.NotFound, "Command not found");

  return { ...place, command: toAPICommand(command) };
};
