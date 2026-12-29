import {
  type APIApplicationCommandChoice,
  type APIApplicationCommandOption,
  type APIApplicationCommandOptions,
  type APIComponentEmoji,
  ExpressionType,
  hasSubcommands,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { getExpression, getMember } from "./Helpers";
import { parseReactionEmojiInput } from "./reactions";

const loadCustomEmoji = async (
  id: string,
  botId: string,
): Promise<APIComponentEmoji> => {
  const expression = await getExpression(id);
  const canUse =
    expression?.type === ExpressionType.Emoji &&
    (expression.spaceId
      ? !!(await getMember(expression.spaceId, botId, true))
      : expression.authorId === botId);
  if (!expression || !canUse)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `Your bot can't use the emoji ${id}`,
    );

  return {
    id: expression.id,
    name: expression.name,
    animated: expression.animated,
  };
};

const listValueOptions = (
  options: APIApplicationCommandOptions,
): APIApplicationCommandOption[] =>
  hasSubcommands(options)
    ? options.flatMap((option) => listValueOptions(option.options))
    : options;

const listChoices = (
  options: APIApplicationCommandOptions,
): APIApplicationCommandChoice[] =>
  listValueOptions(options).flatMap<APIApplicationCommandChoice>((option) =>
    "choices" in option ? (option.choices ?? []) : [],
  );

export const resolveCommandEmojis = async <
  Command extends { options: APIApplicationCommandOptions },
>(
  commands: Command[],
  botId: string,
): Promise<Command[]> => {
  const resolved = structuredClone(commands);
  const customEmojis = new Map<string, APIComponentEmoji>();

  for (const choice of resolved.flatMap(({ options }) =>
    listChoices(options),
  )) {
    if (!choice.emoji) continue;

    const { id, name } = choice.emoji;
    if (!id) {
      parseReactionEmojiInput({ type: "unicode", value: name });
      continue;
    }

    const emoji = customEmojis.get(id) ?? (await loadCustomEmoji(id, botId));
    customEmojis.set(id, emoji);
    choice.emoji = emoji;
  }

  return resolved;
};
