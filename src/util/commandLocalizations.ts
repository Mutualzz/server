import type {
  APIApplicationCommand,
  APIApplicationCommandOption,
  APIApplicationSubcommand,
  APIApplicationSubcommandGroup,
  CommandLocale,
  LocalizableText,
} from "@mutualzz/types";

type CommandOption =
  | APIApplicationCommandOption
  | APIApplicationSubcommand
  | APIApplicationSubcommandGroup;

const localizeText = <Item extends LocalizableText>(
  { nameLocalizations, descriptionLocalizations, ...item }: Item,
  locale: CommandLocale | undefined,
) => {
  const nameLocalized = locale && nameLocalizations?.[locale];
  const descriptionLocalized = locale && descriptionLocalizations?.[locale];

  return {
    ...item,
    ...(nameLocalized && { nameLocalized }),
    ...(descriptionLocalized && { descriptionLocalized }),
  };
};

const localizeOption = (
  option: CommandOption,
  locale: CommandLocale | undefined,
): CommandOption => {
  const localized = localizeText(option, locale);

  return {
    ...localized,
    ...("options" in option && {
      options: option.options.map((inner) => localizeOption(inner, locale)),
    }),
    ...("choices" in option && {
      choices: option.choices?.map((choice) => localizeText(choice, locale)),
    }),
  } as CommandOption;
};

export const localizeCommand = (
  command: APIApplicationCommand,
  locale: CommandLocale | undefined,
): APIApplicationCommand => ({
  ...localizeText(command, locale),
  options: command.options.map((option) =>
    localizeOption(option, locale),
  ) as APIApplicationCommand["options"],
});
