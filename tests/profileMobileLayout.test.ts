import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateProfileMobileLayout } from "@mutualzz/validators";
import {
  filterMobileLayoutForBlocks,
  normalizeMobileLayout,
} from "../src/util/profileMobileLayout.ts";

const blocks = [
  { id: "text", type: "text" as const },
  { id: "gallery", type: "gallery" as const },
  { id: "activity", type: "activity" as const },
];

describe("normalizeMobileLayout", () => {
  test("drops entries for blocks that don't exist and duplicates", () => {
    const layout = normalizeMobileLayout(blocks, [
      { id: "text", size: "s", order: 0 },
      { id: "missing", size: "m", order: 1 },
      { id: "text", size: "l", order: 2 },
    ]);
    assert.deepEqual(layout, [{ id: "text", size: "s", order: 0 }]);
  });

  test("sorts by order and renumbers from zero", () => {
    const layout = normalizeMobileLayout(blocks, [
      { id: "gallery", size: "m", order: 40 },
      { id: "text", size: "s", order: 7 },
    ]);
    assert.deepEqual(
      layout.map((entry) => [entry.id, entry.order]),
      [
        ["text", 0],
        ["gallery", 1],
      ],
    );
  });

  test("moves unsupported sizes to the nearest supported one", () => {
    const layout = normalizeMobileLayout(blocks, [
      { id: "gallery", size: "s", order: 0 },
      { id: "activity", size: "l", order: 1 },
    ]);
    assert.equal(layout[0].size, "m");
    assert.equal(layout[1].size, "m");
  });

  test("keeps hidden only when true", () => {
    const layout = normalizeMobileLayout(blocks, [
      { id: "text", size: "s", order: 0, hidden: true },
      { id: "gallery", size: "m", order: 1, hidden: false },
    ]);
    assert.equal(layout[0].hidden, true);
    assert.equal("hidden" in layout[1], false);
  });
});

describe("filterMobileLayoutForBlocks", () => {
  test("keeps only entries whose block the viewer can see", () => {
    const layout = filterMobileLayoutForBlocks(
      [
        { id: "text", size: "s", order: 0 },
        { id: "gallery", size: "m", order: 1 },
      ],
      [{ id: "gallery" }],
    );
    assert.deepEqual(
      layout.map((entry) => entry.id),
      ["gallery"],
    );
  });
});

describe("validateProfileMobileLayout", () => {
  test("refuses the same block twice", () => {
    const result = validateProfileMobileLayout.safeParse([
      { id: "text", size: "s", order: 0 },
      { id: "text", size: "m", order: 1 },
    ]);
    assert.equal(result.success, false);
  });

  test("refuses unknown sizes", () => {
    const result = validateProfileMobileLayout.safeParse([
      { id: "text", size: "xl", order: 0 },
    ]);
    assert.equal(result.success, false);
  });
});
