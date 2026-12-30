import {
  hasAll,
  type PermissionFlag,
  permissionFlags,
} from "@mutualzz/bitfield";
import {
  applicationBotsTable,
  applicationCommandsTable,
  applicationUserInstallsTable,
  db,
  spaceBansTable,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APIApplicationCommand,
  type APIChannelCommands,
  type APIUser,
  ApplicationIntegrationType,
  type AuthorizingIntegrationOwners,
  type CommandLocale,
  InteractionContextType,
  isThreadChannelType,
} from "@mutualzz/types";
import { and, arrayContains, asc, eq, isNull, or, sql } from "drizzle-orm";
import { localizeCommand } from "./commandLocalizations";
import { loadCommandPermissions } from "./commandPermissionRules";
import { isCommandAllowed } from "./commandPermissions";
import { canWriteInDm } from "./dmAccess";
import { getMemberRoles, getUser } from "./Helpers";
import { canViewChannel, isUserInstalled } from "./installedApp";
import { isNsfwChannelId } from "./nsfw";
import { requireChannelAccess } from "./permissions/channelAccess";

type CommandRow = typeof applicationCommandsTable.$inferSelect;

interface UsableCommand {
  command: CommandRow;
  isUserApp: boolean;
}

const COMMAND_PERMISSIONS: PermissionFlag[] = [
  "ViewChannel",
  "UseApplicationCommands",
];

const supportsInstall = (type: ApplicationIntegrationType) =>
  or(
    isNull(applicationCommandsTable.integrationTypes),
    arrayContains(applicationCommandsTable.integrationTypes, [type]),
  );

const worksIn = (context: InteractionContextType) =>
  or(
    isNull(applicationCommandsTable.contexts),
    arrayContains(applicationCommandsTable.contexts, [context]),
  );

const commandKey = ({ applicationId, type, name }: CommandRow) =>
  `${applicationId}:${type}:${name}`;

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
  integrationTypes: command.integrationTypes,
  contexts: command.contexts,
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
        supportsInstall(ApplicationIntegrationType.SpaceInstall),
        worksIn(InteractionContextType.Space),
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
    const key = commandKey(command);
    if (!commands.has(key)) commands.set(key, command);
  }
  return [...commands.values()];
};

const loadUserAppCommands = async (userId: string, spaceId: string | null) => {
  const rows = await db
    .select({ command: applicationCommandsTable })
    .from(applicationCommandsTable)
    .innerJoin(
      applicationUserInstallsTable,
      and(
        eq(applicationUserInstallsTable.userId, BigInt(userId)),
        eq(
          applicationUserInstallsTable.applicationId,
          applicationCommandsTable.applicationId,
        ),
      ),
    )
    .innerJoin(
      applicationBotsTable,
      eq(
        applicationBotsTable.applicationId,
        applicationCommandsTable.applicationId,
      ),
    )
    .leftJoin(
      spaceBansTable,
      and(
        spaceId === null
          ? sql`false`
          : eq(spaceBansTable.spaceId, BigInt(spaceId)),
        eq(spaceBansTable.userId, applicationCommandsTable.applicationId),
      ),
    )
    .where(
      and(
        isNull(applicationCommandsTable.spaceId),
        isNull(spaceBansTable.userId),
        arrayContains(applicationBotsTable.integrationTypes, [
          ApplicationIntegrationType.UserInstall,
        ]),
        supportsInstall(ApplicationIntegrationType.UserInstall),
        worksIn(
          spaceId === null
            ? InteractionContextType.PrivateChannel
            : InteractionContextType.Space,
        ),
      ),
    )
    .orderBy(asc(applicationCommandsTable.name));

  return rows.map(({ command }) => command);
};

const hideNsfwCommands = async (
  commands: UsableCommand[],
  channelId: string,
) =>
  commands.some(({ command }) => command.nsfw) &&
  !(await isNsfwChannelId(channelId))
    ? commands.filter(({ command }) => !command.nsfw)
    : commands;

const loadUsableCommands = async (channelId: string, userId: string) => {
  const place = await requireChannelAccess({
    channelId,
    userId,
    needed: COMMAND_PERMISSIONS,
  });

  const { space, channel, permissions } = place;
  if (!space) {
    const commands = (await canWriteInDm(channel, userId))
      ? await loadUserAppCommands(userId, null)
      : [];
    return {
      ...place,
      commands: await hideNsfwCommands(
        commands.map((command) => ({ command, isUserApp: true })),
        channelId,
      ),
    };
  }

  const { bits } = permissions;
  const [spaceCommands, userAppCommands] = await Promise.all([
    loadSpaceCommands(space.id),
    loadUserAppCommands(userId, space.id),
  ]);
  const spaceCommandKeys = new Set(spaceCommands.map(commandKey));
  const candidates = await hideNsfwCommands(
    [
      ...(permissions.has("SendMessages") ? spaceCommands : []).map(
        (command) => ({ command, isUserApp: false }),
      ),
      ...userAppCommands
        .filter((command) => !spaceCommandKeys.has(commandKey(command)))
        .map((command) => ({ command, isUserApp: true })),
    ],
    channelId,
  );
  if (candidates.length === 0 || hasAll(bits, permissionFlags.Administrator))
    return { ...place, commands: candidates };

  const [rules, memberRoles] = await Promise.all([
    loadCommandPermissions(space.id),
    getMemberRoles(space.id, userId),
  ]);
  const ruleChannelId =
    isThreadChannelType(channel.type) && channel.parentId
      ? channel.parentId
      : channel.id;

  const commands = candidates.filter(({ command, isUserApp }) => {
    const hasDefaultPermissions = hasAll(bits, command.defaultPermissions);
    if (isUserApp) return hasDefaultPermissions;

    return isCommandAllowed({
      rules: rules.get(command.applicationId.toString()) ?? [],
      commandId: command.id.toString(),
      spaceId: String(space.id),
      channelId: String(ruleChannelId),
      userId,
      roleIds: memberRoles.map((role) => String(role.id)),
      hasDefaultPermissions,
    });
  });

  return { ...place, commands };
};

const keepVisibleCommands = async (
  commands: UsableCommand[],
  channelId: string,
) => {
  const spaceBotIds = new Set(
    commands
      .filter(({ isUserApp }) => !isUserApp)
      .map(({ command }) => command.applicationId.toString()),
  );
  const hiddenBotIds = new Set<string>();
  await Promise.all(
    [...spaceBotIds].map(async (botId) => {
      if (!(await canViewChannel(botId, channelId))) hiddenBotIds.add(botId);
    }),
  );

  return commands.filter(
    ({ command, isUserApp }) =>
      isUserApp || !hiddenBotIds.has(command.applicationId.toString()),
  );
};

export const listChannelCommands = async (
  channelId: string,
  userId: string,
  locale?: CommandLocale,
): Promise<APIChannelCommands> => {
  const usable = await loadUsableCommands(channelId, userId);
  const visible = await keepVisibleCommands(usable.commands, channelId);

  const botIds = [
    ...new Set(visible.map(({ command }) => command.applicationId.toString())),
  ];
  const bots = (
    await Promise.all(botIds.map((botId) => getUser(botId)))
  ).filter((bot): bot is APIUser => bot !== null);
  const foundBotIds = new Set(bots.map((bot) => bot.id));

  return {
    commands: visible
      .map(({ command }) => toAPICommand(command))
      .filter((command) => foundBotIds.has(command.applicationId))
      .map((command) => localizeCommand(command, locale)),
    bots,
  };
};

const findInstallOwners = async (
  { command, isUserApp }: UsableCommand,
  spaceId: string | null,
  userId: string,
): Promise<AuthorizingIntegrationOwners> => {
  if (isUserApp || spaceId === null)
    return { [ApplicationIntegrationType.UserInstall]: userId };

  const owners = { [ApplicationIntegrationType.SpaceInstall]: spaceId };
  return (await isUserInstalled(userId, command.applicationId.toString()))
    ? { ...owners, [ApplicationIntegrationType.UserInstall]: userId }
    : owners;
};

export const requireUsableCommand = async (
  channelId: string,
  userId: string,
  commandId: string,
) => {
  const { commands, ...place } = await loadUsableCommands(channelId, userId);
  const [usable] = await keepVisibleCommands(
    commands.filter(({ command }) => command.id === BigInt(commandId)),
    channelId,
  );
  if (!usable)
    throw new HttpException(HttpStatusCode.NotFound, "Command not found");

  return {
    ...place,
    command: toAPICommand(usable.command),
    authorizingIntegrationOwners: await findInstallOwners(
      usable,
      place.space && String(place.space.id),
      userId,
    ),
  };
};
