import {
  type APIApplicationCommandChoice,
  type APIAutocompleteOption,
  type APIPrivateUser,
  ApplicationCommandOptionType,
  type GatewayInteractionAutocompletePayload,
  HttpException,
  HttpStatusCode,
  InteractionType,
  type SentOptionValue,
} from "@mutualzz/types";
import { checkCommandOptions } from "./commandOptions";
import {
  FIRST_ANSWER_ERROR,
  FIRST_ANSWER_MS,
  loadInteraction,
} from "./interactionReplies";
import {
  interactionKey,
  requireRunnableCommand,
  startInteraction,
} from "./interactions";
import { getPermissionUserId } from "./installedApp";
import { withEmojis } from "./messages/componentEmojis";
import { emitEvent } from "./RabbitMQ";
import { redis } from "./Redis";
import { findSubcommand, nestOptions } from "./subcommands";

interface RequestChoicesInput {
  user: APIPrivateUser;
  channelId: string;
  commandId: string;
  subcommand: string[];
  options: { name: string; value: SentOptionValue }[];
  focused: { name: string; value: string };
}

export const requestChoices = async ({
  user,
  channelId,
  commandId,
  subcommand,
  options,
  focused,
}: RequestChoicesInput) => {
  const { space, channel, command, authorizingIntegrationOwners } =
    await requireRunnableCommand(user, channelId, commandId);
  const spaceId = space?.id ?? null;

  const target = findSubcommand(command, subcommand);
  const focusedOption = target.options.find(
    ({ name }) => name === focused.name,
  );
  if (
    !focusedOption ||
    !("autocomplete" in focusedOption) ||
    !focusedOption.autocomplete
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `${focused.name} doesn't have autocomplete`,
    );

  const checkedOptions = await checkCommandOptions(
    target.options
      .filter((option) => option !== focusedOption)
      .map((option) => ({ ...option, required: false })),
    options,
    { spaceId, channelId: channel.id, userId: user.id },
  );
  const sentOptions: APIAutocompleteOption[] = [
    ...checkedOptions,
    { ...focused, type: focusedOption.type, focused: true },
  ];

  return startInteraction({
    userId: user.id,
    applicationId: command.applicationId,
    spaceId,
    channelId: channel.id,
    authorizingIntegrationOwners,
    source: {
      type: InteractionType.Autocomplete,
      command: {
        id: command.id,
        name: command.name,
        options: nestOptions(
          subcommand,
          target.options.flatMap(
            ({ name }) => sentOptions.find((sent) => sent.name === name) ?? [],
          ),
        ),
      },
    },
    focusedType: focusedOption.type,
  });
};

const fitsType = (
  { value }: APIApplicationCommandChoice,
  type: ApplicationCommandOptionType | undefined,
) => {
  switch (type) {
    case ApplicationCommandOptionType.Integer:
      return Number.isSafeInteger(value);
    case ApplicationCommandOptionType.Number:
      return typeof value === "number";
    default:
      return typeof value === "string";
  }
};

export const sendChoices = async (
  token: string,
  bot: APIPrivateUser,
  choices: APIApplicationCommandChoice[],
) => {
  const interaction = await loadInteraction(token, bot);
  if (interaction.type !== InteractionType.Autocomplete)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This interaction can't be answered with choices",
    );
  if (Date.now() - interaction.createdAt > FIRST_ANSWER_MS)
    throw new HttpException(HttpStatusCode.BadRequest, FIRST_ANSWER_ERROR);

  const misfit = choices.find(
    (choice) => !fitsType(choice, interaction.focusedType),
  );
  if (misfit)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `The value of ${misfit.name} doesn't match the type of the option`,
    );

  const resolvedChoices = await withEmojis(choices, {
    channelId: interaction.channelId,
    userId: bot.id,
    permissionUserId: getPermissionUserId(interaction),
  });

  if ((await redis.del(interactionKey(token))) === 0)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This interaction was already answered",
    );

  const payload: GatewayInteractionAutocompletePayload = {
    id: interaction.id,
    choices: resolvedChoices,
  };
  await emitEvent({
    event: "InteractionAutocomplete",
    user_id: interaction.userId,
    data: payload,
  });
};
