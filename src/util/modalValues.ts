import {
  type APIAttachment,
  type APIFileField,
  type APIModalAnswer,
  type APIModalField,
  type APIModalValue,
  type APITextField,
  ComponentType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { parsePickedColor } from "@mutualzz/validators";
import { isAllowedFile } from "./interactionFiles";
import { checkMenuValues, checkValueCount } from "./menuValues";
import { checkPickedDate, checkPickedEmoji } from "./pickerValues";

export interface ModalPlace {
  spaceId: string;
  channelId: string;
  userId: string;
}

type UploadedFile = Express.Multer.File;

const refuse = (problem: string): never => {
  throw new HttpException(HttpStatusCode.BadRequest, problem);
};

const checkText = (
  { required, minLength, maxLength }: APITextField,
  value: string,
) => {
  if (!value.trim()) return required ? refuse("This is required") : value;
  if (value.length < minLength)
    refuse(`Must be at least ${minLength} characters`);
  if (value.length > maxLength)
    refuse(`Must be at most ${maxLength} characters`);
  return value;
};

const checkFiles = (field: APIFileField, files: UploadedFile[]) => {
  checkValueCount(field, files.length);
  const { fileTypes } = field;
  if (!files.every((file) => isAllowedFile(file, fileTypes)))
    refuse(`Only these files are allowed: ${fileTypes?.join(", ")}`);
};

const readEmpty = (field: APIModalField): CheckedValue => {
  if (field.required) refuse("This is required");

  switch (field.type) {
    case ComponentType.TextInput:
      return { type: field.type, value: "" };
    case ComponentType.Checkbox:
      return { type: field.type, value: false };
    case ComponentType.RadioGroup:
    case ComponentType.ColorPicker:
    case ComponentType.DatePicker:
      return { type: field.type, value: null };
    case ComponentType.EmojiPicker:
      return { type: field.type, emoji: null };
    case ComponentType.FileUpload:
      return { type: field.type, files: [] };
    case ComponentType.MentionableMenu:
      return { type: field.type, values: [], userIds: [], roleIds: [] };
    default:
      return { type: field.type, values: [] };
  }
};

type WithoutId<Value> = Value extends unknown ? Omit<Value, "customId"> : never;
type CheckedValue = WithoutId<APIModalValue>;

const isEmpty = (
  { value, values = [] }: Partial<APIModalAnswer>,
  files: UploadedFile[],
) => !value && values.length === 0 && files.length === 0;

const readValue = async (
  field: APIModalField,
  answer: Partial<APIModalAnswer>,
  files: UploadedFile[],
  place: ModalPlace,
): Promise<CheckedValue> => {
  if (field.type !== ComponentType.FileUpload && files.length > 0)
    refuse("This doesn't take files");
  if (isEmpty(answer, files)) return readEmpty(field);

  const { value, values = [] } = answer;
  if (field.type === ComponentType.Checkbox)
    return typeof value === "boolean"
      ? { type: field.type, value }
      : refuse("Must be true or false");
  const text = typeof value === "string" ? value : "";

  switch (field.type) {
    case ComponentType.TextInput:
      return { type: field.type, value: checkText(field, text) };
    case ComponentType.RadioGroup:
      if (!field.options.some((option) => option.value === text))
        refuse("Must be one of the options");
      return { type: field.type, value: text };
    case ComponentType.CheckboxGroup:
      checkValueCount(field, values.length);
      if (
        !values.every((picked) =>
          field.options.some((option) => option.value === picked),
        )
      )
        refuse("Must be one of the options");
      return { type: field.type, values };
    case ComponentType.ColorPicker:
      return {
        type: field.type,
        value: parsePickedColor(text) ?? refuse("Pick a valid color"),
      };
    case ComponentType.DatePicker:
      return { type: field.type, value: checkPickedDate(field, text) };
    case ComponentType.EmojiPicker:
      return { type: field.type, emoji: await checkPickedEmoji(text, place) };
    case ComponentType.FileUpload:
      checkFiles(field, files);
      return { type: field.type, files: [] };
    default:
      return checkMenuValues(field, values, place);
  }
};

const withLabel = (label: string, error: unknown) =>
  error instanceof HttpException
    ? new HttpException(error.status, `${label}: ${error.message}`)
    : error;

export const checkModalValues = (
  fields: APIModalField[],
  answers: APIModalAnswer[],
  filesByField: UploadedFile[][],
  place: ModalPlace,
): Promise<APIModalValue[]> => {
  const answersById = new Map(
    answers.map((answer) => [answer.customId, answer]),
  );

  return Promise.all(
    fields.map(async (field, index) => {
      try {
        const value = await readValue(
          field,
          answersById.get(field.customId) ?? {},
          filesByField[index] ?? [],
          place,
        );
        return { customId: field.customId, ...value };
      } catch (error) {
        throw withLabel(field.label, error);
      }
    }),
  );
};

export const addModalFiles = async (
  values: APIModalValue[],
  filesByField: UploadedFile[][],
  upload: (files: UploadedFile[]) => Promise<APIAttachment[]>,
): Promise<APIModalValue[]> =>
  Promise.all(
    values.map(async (value, index) =>
      value.type === ComponentType.FileUpload && filesByField[index]?.length
        ? { ...value, files: await upload(filesByField[index]) }
        : value,
    ),
  );
