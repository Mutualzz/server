import emojiRegex from "emojibase-regex";

const CUSTOM_EMOJI_PATTERN = /<a?:[^:\s]+:(\d+)>/g;
const UNICODE_EMOJI_PATTERN = new RegExp(
  emojiRegex.source,
  emojiRegex.flags.includes("g") ? emojiRegex.flags : `${emojiRegex.flags}g`,
);

export const emojiKeysInContent = (content: string | null | undefined) => {
  if (!content) return [];

  const keys = new Set<string>();
  for (const match of content.matchAll(CUSTOM_EMOJI_PATTERN))
    keys.add(`e:${match[1]}`);

  const withoutCustom = content.replace(CUSTOM_EMOJI_PATTERN, " ");
  for (const match of withoutCustom.matchAll(UNICODE_EMOJI_PATTERN))
    keys.add(`u:${match[0]}`);

  return [...keys];
};
