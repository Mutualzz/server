import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emojiKeysInContent } from "../src/util/emojiKeys.ts";

describe("emojiKeysInContent", () => {
  test("returns nothing for empty content", () => {
    assert.deepEqual(emojiKeysInContent(null), []);
    assert.deepEqual(emojiKeysInContent("just words 123"), []);
  });

  test("finds custom and unicode emojis", () => {
    assert.deepEqual(
      emojiKeysInContent("hi <:wave:123> 👍🏽 and <a:party:456> ❤️"),
      ["e:123", "e:456", "u:👍🏽", "u:❤️"],
    );
  });

  test("counts each emoji once per message", () => {
    assert.deepEqual(emojiKeysInContent("🔥🔥🔥 <:fire:9> <:fire:9>"), [
      "e:9",
      "u:🔥",
    ]);
  });
});
