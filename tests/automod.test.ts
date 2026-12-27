import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AutoModActionType,
  AutoModKeywordPreset,
  AutoModTriggerType,
} from "@mutualzz/types";
import {
  automodRuleIssues,
  createAutoModRuleSchema,
  normalizeAutoModMetadata,
} from "@mutualzz/validators";
import {
  compileTriggerMatcher,
  countLinks,
  countUniqueMentions,
  isValidRegexPattern,
  spamFingerprint,
} from "../src/util/automod/matcher.ts";
import { presetOfWord } from "../src/util/automod/presets.ts";

const keywordMatch = (
  keywords: string[],
  content: string,
  extra: { allowList?: string[]; regexPatterns?: string[] } = {},
) =>
  compileTriggerMatcher(AutoModTriggerType.Keyword, {
    keywordFilter: keywords,
    ...extra,
  }).firstMatch(content);

describe("keyword matching like Discord", () => {
  test("prefix wildcard", () => {
    assert.equal(keywordMatch(["cat*"], "go catch it"), "cat*");
    assert.equal(keywordMatch(["cat*"], "a CAtTLE farm"), "cat*");
    assert.equal(keywordMatch(["cat*"], "wildcat"), null);
  });

  test("suffix wildcard", () => {
    assert.equal(keywordMatch(["*cat"], "a wildcat"), "*cat");
    assert.equal(keywordMatch(["*cat"], "copyCat!"), "*cat");
    assert.equal(keywordMatch(["*cat"], "catch"), null);
  });

  test("anywhere wildcard", () => {
    assert.equal(keywordMatch(["*cat*"], "location"), "*cat*");
    assert.equal(keywordMatch(["*cat*"], "eduCation"), "*cat*");
  });

  test("whole word without wildcard", () => {
    assert.equal(keywordMatch(["cat"], "my cat, again"), "cat");
    assert.equal(keywordMatch(["cat"], "catch"), null);
    assert.equal(keywordMatch(["cat"], "location"), null);
  });

  test("phrases", () => {
    assert.equal(keywordMatch(["the mat"], "on   the mat today"), "the mat");
    assert.equal(keywordMatch(["the mat*"], "the matrix"), "the mat*");
    assert.equal(keywordMatch(["*the mat"], "breathe mat"), "*the mat");
    assert.equal(keywordMatch(["the mat"], "the matrix"), null);
  });

  test("special characters are literal", () => {
    assert.equal(keywordMatch(["a.b"], "axb"), null);
    assert.equal(keywordMatch(["a.b"], "say a.b now"), "a.b");
  });

  test("allow list removes matches", () => {
    assert.equal(
      keywordMatch(["*cat*"], "on location", { allowList: ["location"] }),
      null,
    );
    assert.equal(
      keywordMatch(["*cat*"], "location and a cat", {
        allowList: ["location"],
      }),
      "*cat*",
    );
  });

  test("mentions and custom emojis don't match by id", () => {
    assert.equal(keywordMatch(["123"], "<@123> hi"), null);
    assert.equal(keywordMatch(["party"], "<:party:9876>"), "party");
  });

  test("full-width letters are normalized", () => {
    assert.equal(keywordMatch(["cat"], "ｃａｔ"), "cat");
  });

  test("regex patterns run through RE2", () => {
    assert.equal(
      keywordMatch([], "buy now at example dot com", {
        regexPatterns: ["example\\s+dot\\s+com"],
      }),
      "example\\s+dot\\s+com",
    );
    assert.equal(
      keywordMatch([], "a".repeat(5000) + "b", { regexPatterns: ["(a+)+$"] }),
      null,
    );
  });

  test("invalid and backtracking-only patterns are refused", () => {
    assert.equal(isValidRegexPattern("(abc"), false);
    assert.equal(isValidRegexPattern("(a)\\1"), false);
    assert.equal(isValidRegexPattern("(?=x)"), false);
    assert.equal(isValidRegexPattern("\\bfoo\\b"), true);
  });
});

describe("preset word lists", () => {
  const presetMatch = (presets: AutoModKeywordPreset[], content: string) =>
    compileTriggerMatcher(AutoModTriggerType.KeywordPreset, {
      presets,
    }).firstMatch(content);

  test("every word lands in one category", () => {
    assert.equal(presetOfWord("nigger"), AutoModKeywordPreset.Slurs);
    assert.equal(presetOfWord("porn"), AutoModKeywordPreset.SexualContent);
    assert.equal(presetOfWord("shit"), AutoModKeywordPreset.Profanity);
  });

  test("only the picked lists match", () => {
    assert.equal(
      presetMatch([AutoModKeywordPreset.Profanity], "oh shit"),
      "shit",
    );
    assert.equal(presetMatch([AutoModKeywordPreset.Slurs], "oh shit"), null);
    assert.equal(
      presetMatch([AutoModKeywordPreset.SexualContent], "free p0rn here"),
      "porn",
    );
  });

  test("obscenity's own whitelist keeps normal words", () => {
    assert.equal(
      presetMatch([AutoModKeywordPreset.Profanity], "shitake"),
      null,
    );
    assert.equal(presetMatch([AutoModKeywordPreset.Profanity], "hello"), null);
  });

  test("allow list works with presets", () => {
    assert.equal(
      compileTriggerMatcher(AutoModTriggerType.KeywordPreset, {
        presets: [AutoModKeywordPreset.Profanity],
        allowList: ["shit"],
      }).firstMatch("oh shit"),
      null,
    );
  });
});

describe("spam helpers", () => {
  test("unique user and role mentions", () => {
    assert.equal(countUniqueMentions("<@1> <@1> <@!2> <@&3> <#4>"), 3);
  });

  test("links", () => {
    assert.equal(countLinks("a https://a.com b http://b.org/x c"), 2);
  });

  test("fingerprints ignore case and spacing", () => {
    assert.equal(
      spamFingerprint("Hello   World "),
      spamFingerprint("hello world"),
    );
  });
});

describe("rule validation", () => {
  test("keyword rules need keywords or patterns", () => {
    const issues = automodRuleIssues(
      AutoModTriggerType.Keyword,
      { keywordFilter: [], regexPatterns: [] },
      [{ type: AutoModActionType.BlockMessage }],
    );
    assert.equal(issues[0]?.path, "triggerMetadata.keywordFilter");
  });

  test("timeout is only allowed on keyword and mention spam rules", () => {
    const action = {
      type: AutoModActionType.Timeout,
      metadata: { durationSeconds: 60 },
    };
    assert.equal(
      automodRuleIssues(
        AutoModTriggerType.KeywordPreset,
        { presets: [AutoModKeywordPreset.Slurs] },
        [action],
      ).length,
      1,
    );
    assert.equal(
      automodRuleIssues(
        AutoModTriggerType.MentionSpam,
        { mentionTotalLimit: 5 },
        [action],
      ).length,
      0,
    );
  });

  test("alerts need a channel and actions can't repeat", () => {
    const issues = automodRuleIssues(
      AutoModTriggerType.Keyword,
      { keywordFilter: ["cat"] },
      [
        { type: AutoModActionType.SendAlertMessage },
        { type: AutoModActionType.BlockMessage },
        { type: AutoModActionType.BlockMessage },
      ],
    );
    assert.deepEqual(
      issues.map((issue) => issue.message),
      ["Pick a channel for alerts", "Each action can only be used once"],
    );
  });

  test("spam rules need one check on", () => {
    const metadata = normalizeAutoModMetadata(AutoModTriggerType.Spam, {});
    assert.equal(
      automodRuleIssues(AutoModTriggerType.Spam, metadata, [
        { type: AutoModActionType.BlockMessage },
      ])[0]?.path,
      "triggerMetadata.spam",
    );
  });

  test("metadata keeps only the fields of its rule type", () => {
    assert.deepEqual(
      normalizeAutoModMetadata(AutoModTriggerType.MentionSpam, {
        mentionTotalLimit: 5,
        keywordFilter: ["cat"],
      }),
      { mentionTotalLimit: 5 },
    );
  });

  test("limits match Discord", () => {
    const base = {
      name: "Rule",
      triggerType: AutoModTriggerType.Keyword,
      actions: [{ type: AutoModActionType.BlockMessage }],
    };
    assert.equal(
      createAutoModRuleSchema.safeParse({
        ...base,
        triggerMetadata: { keywordFilter: ["x".repeat(61)] },
      }).success,
      false,
    );
    assert.equal(
      createAutoModRuleSchema.safeParse({
        ...base,
        triggerMetadata: { regexPatterns: Array(11).fill("a") },
      }).success,
      false,
    );
    assert.equal(
      createAutoModRuleSchema.safeParse({
        ...base,
        actions: [
          {
            type: AutoModActionType.Timeout,
            metadata: { durationSeconds: 2_419_201 },
          },
        ],
      }).success,
      false,
    );
  });
});
