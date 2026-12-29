import {
  type APIApplicationCommand,
  type APIInteractionOptions,
  ApplicationCommandOptionType,
  hasSubcommands,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";

const refuse = (message: string): never => {
  throw new HttpException(HttpStatusCode.BadRequest, message);
};

export const findSubcommand = (
  command: Pick<APIApplicationCommand, "name" | "options">,
  subcommand: string[],
) => {
  let { options } = command;
  let fullName = command.name;

  for (const name of subcommand) {
    const found = hasSubcommands(options)
      ? options.find((option) => option.name === name)
      : undefined;
    if (!found) return refuse(`/${fullName} has no subcommand called ${name}`);

    options = found.options;
    fullName += ` ${name}`;
  }

  if (hasSubcommands(options))
    return refuse(`Pick a subcommand of /${fullName}`);

  return { fullName, options };
};

export const nestOptions = <Option>(
  [first, second]: string[],
  options: Option[],
): APIInteractionOptions<Option> => {
  if (!first) return options;
  if (!second)
    return [
      { name: first, type: ApplicationCommandOptionType.Subcommand, options },
    ];

  return [
    {
      name: first,
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: second,
          type: ApplicationCommandOptionType.Subcommand,
          options,
        },
      ],
    },
  ];
};
