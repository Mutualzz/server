import { AutoModKeywordPreset } from "@mutualzz/types";
import {
  DataSet,
  englishDataset,
  englishRecommendedTransformers,
  RegExpMatcher,
} from "obscenity";

interface PresetMetadata {
  originalWord: string;
}

const SLURS = new Set([
  "abeed",
  "abo",
  "africoon",
  "arabush",
  "boonga",
  "chingchong",
  "chink",
  "dyke",
  "fag",
  "kike",
  "negro",
  "nigger",
  "retard",
  "spastic",
  "tranny",
]);

const SEXUAL_CONTENT = new Set([
  "anal",
  "anus",
  "bestiality",
  "blowjob",
  "boob",
  "buttplug",
  "cum",
  "deepthroat",
  "dildo",
  "doggystyle",
  "double penetration",
  "ejaculate",
  "felch",
  "fellatio",
  "finger bang",
  "fisting",
  "gangbang",
  "handjob",
  "hentai",
  "hooker",
  "incest",
  "jerk off",
  "jizz",
  "lubejob",
  "masturbate",
  "orgasm",
  "orgy",
  "penis",
  "porn",
  "rape",
  "scat",
  "semen",
  "sex",
  "vagina",
]);

export const presetOfWord = (word: string) => {
  if (SLURS.has(word)) return AutoModKeywordPreset.Slurs;
  if (SEXUAL_CONTENT.has(word)) return AutoModKeywordPreset.SexualContent;
  return AutoModKeywordPreset.Profanity;
};

export interface PresetMatcher {
  firstMatch: (input: string) => string | null;
}

const matcherCache = new Map<string, PresetMatcher>();

export const presetMatcher = (presets: AutoModKeywordPreset[]) => {
  const key = [...new Set(presets)].sort().join(",");
  const cached = matcherCache.get(key);
  if (cached) return cached;

  const wanted = new Set(presets);
  const dataset = new DataSet<PresetMetadata>()
    .addAll(englishDataset)
    .removePhrasesIf(
      (phrase) =>
        !phrase.metadata ||
        !wanted.has(presetOfWord(phrase.metadata.originalWord)),
    );
  const matcher = new RegExpMatcher({
    ...dataset.build(),
    ...englishRecommendedTransformers,
  });

  const built: PresetMatcher = {
    firstMatch: (input) => {
      const [match] = matcher.getAllMatches(input, true);
      if (!match) return null;
      return (
        dataset.getPayloadWithPhraseMetadata(match).phraseMetadata
          ?.originalWord ?? null
      );
    },
  };
  matcherCache.set(key, built);
  return built;
};
