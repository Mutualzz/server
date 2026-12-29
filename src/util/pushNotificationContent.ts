import { stripMarkdown } from "@mutualzz/validators";
import { resolveEmojiShortcodes } from "./pushNotificationEmojis.js";

const customEmojiRegex = /<a?:([^:>]+):\d+>/g;
const mentionUserRegex = /<@!?(\d+)>/g;
const mentionRoleRegex = /<@&(\d+)>/g;
const channelLinkRegex = /<#\d+>/g;
const commandMentionRegex =
  /<\/([^\s/:<>]{1,32}(?: [^\s/:<>]{1,32}){0,2}):\d+>/g;
const timestampRegex = /<t:(-?\d{1,13})(?::([tTdDfFR]))?>/g;
const unicodeEmojiBetweenColonsRegex =
  // eslint-disable-next-line no-misleading-character-class
  /:([\p{Extended_Pictographic}\u200d\ufe0f]+):/gu;

const TIMESTAMP_FORMATS: Record<string, Intl.DateTimeFormatOptions> = {
  t: { timeStyle: "short" },
  T: { timeStyle: "medium" },
  d: { dateStyle: "short" },
  D: { dateStyle: "long" },
  f: { dateStyle: "long", timeStyle: "short" },
  F: { dateStyle: "full", timeStyle: "short" },
  R: { dateStyle: "long", timeStyle: "short" },
};
const MAX_TIMESTAMP_SECONDS = 8_640_000_000_000;

function formatTimestamp(raw: string, rawSeconds: string, style = "f") {
  const seconds = Number(rawSeconds);
  if (Math.abs(seconds) > MAX_TIMESTAMP_SECONDS) return raw;

  const options = TIMESTAMP_FORMATS[style];
  const formatted = new Intl.DateTimeFormat("en", {
    ...options,
    timeZone: "UTC",
  }).format(seconds * 1000);

  return options.timeStyle ? `${formatted} UTC` : formatted;
}

function stripFormattingMarkers(text: string): string {
  const stripped = stripMarkdown(text, (content, protect) =>
    resolveEmojiShortcodes(
      content
        .replace(mentionUserRegex, "@user")
        .replace(mentionRoleRegex, "@role")
        .replace(channelLinkRegex, "#channel")
        .replace(commandMentionRegex, (_match, name: string) =>
          protect(`/${name}`),
        )
        .replace(
          timestampRegex,
          (raw: string, rawSeconds: string, style?: string) =>
            protect(formatTimestamp(raw, rawSeconds, style)),
        )
        .replace(customEmojiRegex, ":$1:")
        .replace(unicodeEmojiBetweenColonsRegex, "$1"),
    ),
  );

  return stripped.replace(/\s+/g, " ").trim();
}

export function formatPushNotificationBody(
  content: string | null | undefined,
  authorName: string,
  maxLength = 120,
): string {
  if (!content?.trim()) {
    return `${authorName} sent a message`;
  }

  const stripped = stripFormattingMarkers(content);
  if (!stripped) {
    return `${authorName} sent a message`;
  }

  if (stripped.length <= maxLength) {
    return stripped;
  }

  return `${stripped.slice(0, maxLength - 3)}...`;
}
