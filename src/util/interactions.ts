import {
  HttpException,
  HttpStatusCode,
  InteractionType,
  isThreadChannelType,
  type APIAutocompleteInteraction,
  type APIApplicationCommand,
  type APICommandInteraction,
  type APICommandInteractionData,
  ApplicationCommandType,
  type ApplicationCommandOptionType,
  type APIComponentInteraction,
  type APIModalInteraction,
  type APIInteraction,
  type APIPrivateUser,
  type AuthorizingIntegrationOwners,
  getInstallingUserId,
  InteractionContextType,
  type SentOptionValue,
} from "@mutualzz/types";
import { redis } from "./Redis";
import { emitEvent } from "./RabbitMQ";
import crypto from "crypto";
import { requireNotRestricted } from "./permissions/restriction";
import { requireUsableCommand } from "./applicationCommands";
import { getThreadMetadataRow } from "./threads";
import {
  checkCommandOptions,
  type CommandPlace,
  keepOptionFiles,
} from "./commandOptions";
import { reserveCommandCooldown } from "./commandCooldown";
import { loadTargetMessage, loadTargetUser } from "./commandTargets";
import { getUser } from "./Helpers";
import { isSlowmodeActiveFor, reserveSlowmodeSlot } from "./messages/slowmode";
import { Snowflake } from "./Snowflake";
import { findSubcommand, nestOptions } from "./subcommands";

export const INTERACTION_TTL_SECONDS = 15 * 60;
const AUTOCOMPLETE_TTL_SECONDS = 10;

export interface StoredInteraction {
  id: string;
  type: InteractionType;
  applicationId: string;
  spaceId: string | null;
  channelId: string;
  userId: string;
  commandName?: string;
  commandType?: ApplicationCommandType;
  messageId?: string;
  focusedType?: ApplicationCommandOptionType;
  authorizingIntegrationOwners: AuthorizingIntegrationOwners;
  createdAt: number;
}

export const interactionKey = (token: string) => `interactions:${token}`;

const saveInteraction = (token: string, interaction: StoredInteraction) =>
  redis.set(
    interactionKey(token),
    JSON.stringify(interaction),
    "EX",
    interaction.type === InteractionType.Autocomplete
      ? AUTOCOMPLETE_TTL_SECONDS
      : INTERACTION_TTL_SECONDS,
  );

type InteractionSource =
  | Pick<APICommandInteraction, "type" | "command">
  | Pick<APIComponentInteraction, "type" | "component">
  | Pick<APIModalInteraction, "type" | "modal">
  | Pick<APIAutocompleteInteraction, "type" | "command">;

const contextCommandType = (source: InteractionSource) =>
  source.type === InteractionType.Command &&
  source.command.type !== ApplicationCommandType.Slash
    ? source.command.type
    : undefined;

const sourceMessageId = (source: InteractionSource) => {
  switch (source.type) {
    case InteractionType.Component:
      return source.component.messageId;
    case InteractionType.Modal:
      return source.modal.messageId;
  }
};

interface StartInteractionInput {
  userId: string;
  applicationId: string;
  spaceId: string | null;
  channelId: string;
  authorizingIntegrationOwners: AuthorizingIntegrationOwners;
  source: InteractionSource;
  commandName?: string;
  focusedType?: ApplicationCommandOptionType;
}

export const startInteraction = async ({
  userId,
  applicationId,
  spaceId,
  channelId,
  authorizingIntegrationOwners,
  source,
  commandName,
  focusedType,
}: StartInteractionInput) => {
  const user = await getUser(userId);
  if (!user) throw new HttpException(HttpStatusCode.NotFound, "User not found");

  const interaction: APIInteraction = {
    id: Snowflake.generate(),
    applicationId,
    token: crypto.randomBytes(32).toString("base64url"),
    spaceId,
    channelId,
    user,
    context:
      spaceId === null
        ? InteractionContextType.PrivateChannel
        : InteractionContextType.Space,
    authorizingIntegrationOwners,
    ...source,
  };

  await saveInteraction(interaction.token, {
    id: interaction.id,
    type: source.type,
    applicationId,
    spaceId,
    channelId,
    userId,
    commandName,
    commandType: contextCommandType(source),
    messageId: sourceMessageId(source),
    focusedType,
    authorizingIntegrationOwners,
    createdAt: Date.now(),
  });

  await emitEvent({
    event: "InteractionCreate",
    user_id: applicationId,
    data: interaction,
  });

  return interaction.id;
};

export const requireRunnableCommand = async (
  user: APIPrivateUser,
  channelId: string,
  commandId: string,
) => {
  requireNotRestricted(user);

  const usable = await requireUsableCommand(channelId, user.id, commandId);
  const { channel, permissions } = usable;

  if (isThreadChannelType(channel.type)) {
    const thread = await getThreadMetadataRow(channel.id);
    if (thread?.locked && !permissions.has("ManageThreads"))
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "This thread is locked",
      );
  }

  return usable;
};

interface RunCommandInput {
  user: APIPrivateUser;
  channelId: string;
  commandId: string;
  subcommand: string[];
  options: { name: string; value: SentOptionValue }[];
  targetId?: string;
  files: Express.Multer.File[];
}

const readCommandData = async (
  { id, name, type, ...command }: APIApplicationCommand,
  {
    subcommand,
    options,
    targetId,
    files,
  }: Omit<RunCommandInput, "user" | "channelId" | "commandId">,
  place: CommandPlace,
  isUserApp: boolean,
): Promise<{
  commandName: string;
  finishData: () => Promise<APICommandInteractionData>;
}> => {
  switch (type) {
    case ApplicationCommandType.User: {
      const targetUser = await loadTargetUser(place, targetId);
      return {
        commandName: name,
        finishData: async () => ({ id, name, type, targetUser }),
      };
    }
    case ApplicationCommandType.Message: {
      const targetMessage = await loadTargetMessage(
        place,
        command.applicationId,
        isUserApp,
        targetId,
      );
      return {
        commandName: name,
        finishData: async () => ({ id, name, type, targetMessage }),
      };
    }
    case ApplicationCommandType.Slash: {
      const picked = findSubcommand({ name, ...command }, subcommand);
      const checkedOptions = await checkCommandOptions(
        picked.options,
        options,
        place,
        files,
      );
      return {
        commandName: picked.fullName,
        finishData: async () => ({
          id,
          name,
          type,
          options: nestOptions(
            subcommand,
            await keepOptionFiles(checkedOptions, files),
          ),
        }),
      };
    }
  }
};

export const runCommand = async ({
  user,
  channelId,
  commandId,
  ...sent
}: RunCommandInput) => {
  const { space, channel, command, authorizingIntegrationOwners } =
    await requireRunnableCommand(user, channelId, commandId);

  const spaceId = space?.id ?? null;

  const { commandName, finishData } = await readCommandData(
    command,
    sent,
    { spaceId, channelId: channel.id, userId: user.id },
    getInstallingUserId(authorizingIntegrationOwners) !== null,
  );

  const releaseCooldown = await reserveCommandCooldown(
    command,
    spaceId ?? channel.id,
    user.id,
  );

  try {
    if (
      channel.rateLimitPerUser &&
      (await isSlowmodeActiveFor(channel, user.id))
    )
      await reserveSlowmodeSlot(channel.id, user.id, channel.rateLimitPerUser);

    return await startInteraction({
      userId: user.id,
      applicationId: command.applicationId,
      spaceId,
      channelId: channel.id,
      authorizingIntegrationOwners,
      source: {
        type: InteractionType.Command,
        command: await finishData(),
      },
      commandName,
    });
  } catch (error) {
    await releaseCooldown?.();
    throw error;
  }
};
