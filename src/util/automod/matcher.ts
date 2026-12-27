import {
  type APIAutoModTriggerMetadata,
  AutoModTriggerType,
} from "@mutualzz/types";
import RE2 from "re2";
import { presetMatcher } from "./presets.ts";

const WORD_CHARACTER = "[\\p{L}\\p{N}]";
const MARKUP_MENTION = /<(?:@[!&]?|#)\d+>/g;
const MARKUP_EMOJI = /<a?:(\w+):\d+>/g;
const LINK = /https?:\/\/[^\s<>]+/gi;
const USER_MENTION = /<@!?(\d+)>/g;
const ROLE_MENTION = /<@&(\d+)>/g;

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

export const keywordSource = (keyword: string) => {
  const trimmed = keyword.trim().toLowerCase();
  const leadingWildcard = trimmed.startsWith("*");
  const trailingWildcard = trimmed.endsWith("*");
  const core = trimmed.replace(/^\*+|\*+$/g, "").trim();
  const body = core.split(/\s+/).map(escapeRegExp).join("\\s+");
  const before = leadingWildcard ? "" : `(?<!${WORD_CHARACTER})`;
  const after = trailingWildcard ? "" : `(?!${WORD_CHARACTER})`;
  return `${before}${body}${after}`;
};

const combinedRegExp = (keywords: string[]) =>
  keywords.length === 0
    ? null
    : new RegExp(keywords.map(keywordSource).join("|"), "giu");

export const normalizeContent = (content: string) =>
  content
    .normalize("NFKC")
    .replace(MARKUP_MENTION, " ")
    .replace(MARKUP_EMOJI, ":$1:");

export const isValidRegexPattern = (pattern: string) => {
  try {
    new RE2(pattern, "iu");
    return true;
  } catch {
    return false;
  }
};

export interface CompiledRule {
  firstMatch: (content: string) => string | null;
}

export const compileTriggerMatcher = (
  triggerType: AutoModTriggerType,
  metadata: APIAutoModTriggerMetadata,
): CompiledRule => {
  const allowList = combinedRegExp(metadata.allowList ?? []);
  const withoutAllowed = (content: string) => {
    const normalized = normalizeContent(content);
    return allowList ? normalized.replace(allowList, " ") : normalized;
  };

  if (triggerType === AutoModTriggerType.KeywordPreset) {
    const presets = presetMatcher(metadata.presets ?? []);
    return {
      firstMatch: (content) => presets.firstMatch(withoutAllowed(content)),
    };
  }

  const keywords = metadata.keywordFilter ?? [];
  const keywordRegExp = combinedRegExp(keywords);
  const keywordRegExps = keywords.map((keyword) => ({
    keyword,
    regExp: new RegExp(keywordSource(keyword), "iu"),
  }));
  const patterns = (metadata.regexPatterns ?? []).flatMap((pattern) => {
    try {
      return [{ pattern, regExp: new RE2(pattern, "iu") }];
    } catch {
      return [];
    }
  });

  return {
    firstMatch: (content) => {
      const text = withoutAllowed(content);
      if (keywordRegExp) {
        keywordRegExp.lastIndex = 0;
        if (keywordRegExp.test(text))
          return (
            keywordRegExps.find(({ regExp }) => regExp.test(text))?.keyword ??
            null
          );
      }
      return patterns.find(({ regExp }) => regExp.test(text))?.pattern ?? null;
    },
  };
};

export const countUniqueMentions = (content: string) => {
  const users = new Set(
    [...content.matchAll(USER_MENTION)].map((match) => match[1]),
  );
  const roles = new Set(
    [...content.matchAll(ROLE_MENTION)].map((match) => match[1]),
  );
  return users.size + roles.size;
};

export const countLinks = (content: string) => content.match(LINK)?.length ?? 0;

export const spamFingerprint = (content: string) =>
  normalizeContent(content).toLowerCase().replace(/\s+/g, " ").trim();
