import { db, rolesTable } from "@mutualzz/database";
import {
  type APIApplicationCommandOption,
  type APIInteractionListOption,
  type APIInteractionOption,
  type APIInteractionValueOption,
  ApplicationCommandOptionType,
  type ChannelType,
  DatePickerStyle,
  HttpException,
  HttpStatusCode,
  type InteractionOptionValue,
  type SentOptionValue,
} from "@mutualzz/types";
import {
  isDateInRange,
  isSnowflake,
  parsePickedColor,
  parsePickedDate,
} from "@mutualzz/validators";
import { and, eq } from "drizzle-orm";
import { getMember, isChannelRecipient } from "./Helpers";
import { createFileFolder, isAllowedFile } from "./interactionFiles";
import { uploadMessageAttachments } from "./messages/attachments";
import { checkPickedEmoji } from "./pickerValues";
import { requireChannelPermissions } from "./permissions";

export interface CommandPlace {
  spaceId: string | null;
  channelId: string;
  userId: string;
}

interface SentOption {
  name: string;
  value: SentOptionValue;
}

type UploadedFile = Express.Multer.File;

export const isInPlace = async (
  { spaceId, channelId }: CommandPlace,
  userId: string,
) =>
  isSnowflake(userId) &&
  (spaceId === null
    ? isChannelRecipient(channelId, userId)
    : !!(await getMember(spaceId, userId, true)));

export const isSpaceRole = async (spaceId: string | null, roleId: string) =>
  spaceId !== null &&
  isSnowflake(roleId) &&
  !!(await db.query.rolesTable.findFirst({
    columns: { id: true },
    where: and(
      eq(rolesTable.id, BigInt(roleId)),
      eq(rolesTable.spaceId, BigInt(spaceId)),
    ),
  }));

export const findVisibleChannel = async (
  { spaceId, userId }: CommandPlace,
  channelId: string,
) => {
  if (spaceId === null || !isSnowflake(channelId)) return null;

  try {
    const { space, channel } = await requireChannelPermissions({
      channelId,
      userId,
      needed: ["ViewChannel"],
    });
    return space.id === spaceId ? channel : null;
  } catch {
    return null;
  }
};

const NOT_A_CHANNEL = "must be a channel in this space";

const findChannelProblem = async (
  channelTypes: ChannelType[] | undefined,
  channelId: string,
  place: CommandPlace,
) => {
  const channel = await findVisibleChannel(place, channelId);
  if (!channel) return NOT_A_CHANNEL;

  return !channelTypes || channelTypes.includes(channel.type)
    ? null
    : "must be another kind of channel";
};

const findProblem = async (
  option: APIApplicationCommandOption,
  value: InteractionOptionValue,
  place: CommandPlace,
  files: UploadedFile[],
): Promise<string | null> => {
  switch (option.type) {
    case ApplicationCommandOptionType.String:
      if (typeof value !== "string") return "must be text";
      if (option.minLength !== undefined && value.length < option.minLength)
        return `must have at least ${option.minLength} characters`;
      if (option.maxLength !== undefined && value.length > option.maxLength)
        return `must have at most ${option.maxLength} characters`;
      break;
    case ApplicationCommandOptionType.Integer:
    case ApplicationCommandOptionType.Number:
      if (typeof value !== "number") return "must be a number";
      if (
        option.type === ApplicationCommandOptionType.Integer &&
        !Number.isSafeInteger(value)
      )
        return "must be a whole number";
      if (option.minValue !== undefined && value < option.minValue)
        return `must be at least ${option.minValue}`;
      if (option.maxValue !== undefined && value > option.maxValue)
        return `must be at most ${option.maxValue}`;
      break;
    case ApplicationCommandOptionType.Boolean:
      return typeof value === "boolean" ? null : "must be true or false";
    case ApplicationCommandOptionType.User:
      return typeof value === "string" && (await isInPlace(place, value))
        ? null
        : place.spaceId === null
          ? "must be someone in this DM"
          : "must be a member of this space";
    case ApplicationCommandOptionType.Channel:
      return typeof value === "string"
        ? findChannelProblem(option.channelTypes, value, place)
        : NOT_A_CHANNEL;
    case ApplicationCommandOptionType.Role:
      return typeof value === "string" &&
        (await isSpaceRole(place.spaceId, value))
        ? null
        : "must be a role in this space";
    case ApplicationCommandOptionType.Mentionable:
      return typeof value === "string" &&
        ((await isSpaceRole(place.spaceId, value)) ||
          (await isInPlace(place, value)))
        ? null
        : place.spaceId === null
          ? "must be someone in this DM"
          : "must be a member or role in this space";
    case ApplicationCommandOptionType.Date: {
      const date =
        typeof value === "string" ? parsePickedDate(option.style, value) : null;
      if (!date)
        return option.style === DatePickerStyle.Date
          ? "must look like 2026-12-31"
          : "must look like 2026-12-31T18:00:00Z";
      return isDateInRange(option, date)
        ? null
        : "is outside the allowed range";
    }
    case ApplicationCommandOptionType.Color:
      return typeof value === "string" && parsePickedColor(value)
        ? null
        : "must look like #5865f2";
    case ApplicationCommandOptionType.Emoji:
      return typeof value === "string" ? null : "must be an emoji";
    case ApplicationCommandOptionType.File: {
      const file = typeof value === "number" ? files[value] : undefined;
      if (!file) return "must be a file";
      return isAllowedFile(file, option.fileTypes)
        ? null
        : `only takes these files: ${option.fileTypes?.join(", ")}`;
    }
  }

  const isChoice =
    !option.choices || option.choices.some((choice) => choice.value === value);
  return isChoice ? null : "must be one of the choices";
};

const readValue = async (
  option: APIApplicationCommandOption,
  value: InteractionOptionValue,
  place: CommandPlace,
): Promise<Omit<APIInteractionValueOption, "name" | "type">> => {
  const text = String(value);

  switch (option.type) {
    case ApplicationCommandOptionType.Mentionable:
      return { value, isRole: await isSpaceRole(place.spaceId, text) };
    case ApplicationCommandOptionType.Date:
      return { value: parsePickedDate(option.style, text) ?? value };
    case ApplicationCommandOptionType.Color:
      return { value: parsePickedColor(text) ?? value };
    case ApplicationCommandOptionType.Emoji: {
      const emoji = await checkPickedEmoji(text, place);
      return { value: emoji.id ?? emoji.name, emoji };
    }
    default:
      return { value };
  }
};

const readValues = async (
  { type }: APIApplicationCommandOption,
  values: InteractionOptionValue[],
  { spaceId }: CommandPlace,
): Promise<Omit<APIInteractionListOption, "name" | "type">> => {
  if (type !== ApplicationCommandOptionType.Mentionable) return { values };

  const ids = values.map(String);
  const areRoles = await Promise.all(ids.map((id) => isSpaceRole(spaceId, id)));
  return {
    values,
    userIds: ids.filter((_id, index) => !areRoles[index]),
    roleIds: ids.filter((_id, index) => areRoles[index]),
  };
};

const refuse = (message: string): never => {
  throw new HttpException(HttpStatusCode.BadRequest, message);
};

const isFileOption = ({ type }: APIInteractionOption) =>
  type === ApplicationCommandOptionType.File;

const readList = (
  { name, maxValues }: { name: string; maxValues?: number },
  value: SentOptionValue,
) => {
  const values = [value].flat();
  const limit = maxValues ?? 1;
  if (values.length > limit)
    refuse(`${name} takes up to ${limit} value${limit === 1 ? "" : "s"}`);
  if (new Set(values).size !== values.length)
    refuse(`${name} has the same value twice`);
  return values;
};

export const checkCommandOptions = async (
  options: APIApplicationCommandOption[],
  sentOptions: SentOption[],
  place: CommandPlace,
  files: UploadedFile[] = [],
) => {
  const sentValues = new Map(
    sentOptions.map((sent) => [sent.name, sent.value]),
  );
  const checked: APIInteractionOption[] = [];

  for (const option of options) {
    const value = sentValues.get(option.name);
    sentValues.delete(option.name);

    if (value === undefined) {
      if (option.required) refuse(`${option.name} is required`);
      continue;
    }

    const values = readList(option, value);
    const problems = await Promise.all(
      values.map((picked) => findProblem(option, picked, place, files)),
    );
    const problem = problems.find(Boolean);
    if (problem) refuse(`${option.name} ${problem}`);

    const isList = "maxValues" in option && !!option.maxValues;
    checked.push({
      name: option.name,
      type: option.type,
      ...(isList
        ? await readValues(option, values, place)
        : await readValue(option, values[0], place)),
    });
  }

  const [unknownName] = sentValues.keys();
  if (unknownName) refuse(`${unknownName} isn't an option of this command`);

  const usedFiles = checked
    .filter(isFileOption)
    .flatMap((option) => ("values" in option ? option.values : option.value));
  if (
    usedFiles.length !== files.length ||
    new Set(usedFiles).size !== files.length
  )
    refuse("Every file has to belong to one option");

  return checked;
};

export const keepOptionFiles = async (
  options: APIInteractionOption[],
  files: UploadedFile[],
) => {
  if (!options.some(isFileOption)) return options;

  const attachments = await uploadMessageAttachments(
    await createFileFolder(),
    files,
    [],
  );
  return options.map((option) => {
    if (!isFileOption(option)) return option;
    if ("values" in option) {
      const pickedFiles = option.values.map(
        (index) => attachments[Number(index)],
      );
      return {
        ...option,
        values: pickedFiles.map(({ id }) => id),
        files: pickedFiles,
      };
    }
    const file = attachments[Number(option.value)];
    return { ...option, value: file.id, file };
  });
};
