import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEquipChanges } from "../src/util/cosmeticEquip.ts";

test("main profile: an id equips, null unequips, undefined keeps", () => {
  assert.deepEqual(
    applyEquipChanges(
      { profileEffect: "1", nameplate: "2" },
      { profileEffect: "3", nameplate: null, decoration: undefined },
      { space: false },
    ),
    { profileEffect: "3" },
  );
});

test("main profile: unequipping everything stores null", () => {
  assert.equal(
    applyEquipChanges({ profileEffect: "1" }, { profileEffect: null }, { space: false }),
    null,
  );
});

test("space: null means none here, main falls back to the main profile", () => {
  assert.deepEqual(
    applyEquipChanges(
      { profileEffect: "1", nameplate: "2" },
      { profileEffect: null, nameplate: "main", decoration: "4" },
      { space: true },
    ),
    { profileEffect: null, decoration: "4" },
  );
});

test("space: no overrides left stores null", () => {
  assert.equal(
    applyEquipChanges({ profileEffect: "1" }, { profileEffect: "main" }, { space: true }),
    null,
  );
});
