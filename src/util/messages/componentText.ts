import type {
  APIComponentRow,
  APIMessageComponent,
  APIModal,
  APIModalField,
} from "@mutualzz/types";

interface TextParts {
  label?: string;
  description?: string;
  placeholder?: string;
  url?: string;
}

const partsOf = (entry: object) => {
  const { label, description, placeholder, url } = entry as TextParts;
  return [label, description, placeholder, url];
};

const textsOf = (component: APIMessageComponent | APIModalField) => {
  const nested: object[] =
    "groups" in component
      ? component.groups.flatMap((group) => [group, ...group.items])
      : "options" in component
        ? component.options
        : [];
  return [component, ...nested].flatMap(partsOf);
};

const joinTexts = (texts: (string | null | undefined)[]) =>
  texts.filter(Boolean).join("\n");

export const withComponentText = (
  content: string | null | undefined,
  components: APIComponentRow[],
) => joinTexts([content, ...components.flat().flatMap(textsOf)]);

export const modalText = ({ title, fields }: APIModal) =>
  joinTexts([
    title,
    ...fields.flatMap((field) => [
      ...textsOf(field),
      "style" in field && typeof field.value === "string" ? field.value : null,
    ]),
  ]);
