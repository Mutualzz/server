import type {
  APIChoiceOption,
  APIComponentEmoji,
  APIComponentRow,
  APIMessageComponent,
  APIModalField,
} from "@mutualzz/types";
import { requireChannelAccess } from "../permissions/channelAccess";
import {
  parseReactionEmojiInput,
  validateReactionExpression,
} from "../reactions";

interface EmojiPlace {
  channelId: string;
  userId: string;
  permissionUserId?: string;
}

export const resolveComponentEmoji = async (
  { id, name }: APIComponentEmoji,
  { channelId, userId, permissionUserId = userId }: EmojiPlace,
): Promise<APIComponentEmoji> => {
  if (!id) {
    parseReactionEmojiInput({ type: "unicode", value: name });
    return { name };
  }

  const { channel, permissions } = await requireChannelAccess({
    channelId,
    userId: permissionUserId,
    needed: ["ViewChannel"],
  });
  const expression = await validateReactionExpression({
    expressionId: id,
    channel,
    userId,
    canUseExternalEmojis: permissions.has("UseExternalEmojis"),
  });

  return {
    id: expression.id,
    name: expression.name,
    animated: expression.animated,
  };
};

const withEmoji = async <Entry extends object>(
  entry: Entry,
  place: EmojiPlace,
): Promise<Entry> => {
  const { emoji } = entry as { emoji?: APIComponentEmoji };
  return emoji
    ? { ...entry, emoji: await resolveComponentEmoji(emoji, place) }
    : entry;
};

export const withEmojis = <Entry extends object>(
  entries: Entry[],
  place: EmojiPlace,
) => Promise.all(entries.map((entry) => withEmoji(entry, place)));

export const resolveEmojisIn = async <
  Component extends APIMessageComponent | APIModalField,
>(
  component: Component,
  place: EmojiPlace,
): Promise<Component> => {
  if ("options" in component)
    return {
      ...component,
      options: await withEmojis<APIChoiceOption>(component.options, place),
    };
  if ("groups" in component)
    return {
      ...component,
      groups: await Promise.all(
        component.groups.map(async (group) => ({
          ...group,
          items: await withEmojis(group.items, place),
        })),
      ),
    };
  return withEmoji(component, place);
};

export const resolveComponentEmojis = (
  rows: APIComponentRow[],
  place: EmojiPlace,
): Promise<APIComponentRow[]> =>
  Promise.all(
    rows.map((row) =>
      Promise.all(row.map((component) => resolveEmojisIn(component, place))),
    ),
  );
