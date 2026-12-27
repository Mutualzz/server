import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  placeBlocksAtDesktopBottom,
  resolveMobileLayout,
  type APIMobileProfileBlock,
  type APIProfileBlock,
} from "@mutualzz/types";
import { mergeMobileWidgets } from "../src/util/mobileWidgetMerge.ts";

const desktopText = (
  id: string,
  content: string,
  rect: { x: number; y: number; width: number; height: number },
): APIProfileBlock => ({
  id,
  type: "text",
  content,
  zIndex: 0,
  ...rect,
});

const mobileText = (
  id: string,
  content: string,
  order: number,
  size: "s" | "m" | "l" = "m",
): APIMobileProfileBlock => ({ id, type: "text", content, order, size });

describe("mergeMobileWidgets", () => {
  test("links a copied widget to its desktop block instead of duplicating it", () => {
    const blocks = [
      desktopText("desk", "hello", { x: 0, y: 0, width: 50, height: 10 }),
    ];
    const result = mergeMobileWidgets(blocks, [
      mobileText("copy", "hello", 0, "l"),
    ]);

    assert.equal(result.blocks.length, 1);
    assert.equal(result.linked, 1);
    assert.deepEqual(result.mobileLayout, [
      { id: "desk", size: "l", order: 0 },
    ]);
  });

  test("adds a mobile-only widget as a block hidden on desktop", () => {
    const blocks = [
      desktopText("desk", "hello", { x: 0, y: 0, width: 50, height: 10 }),
    ];
    const result = mergeMobileWidgets(blocks, [
      mobileText("phone", "only on my phone", 0, "s"),
    ]);

    const added = result.blocks.find((block) => block.id === "phone");
    assert.ok(added);
    assert.equal(added.hiddenOnDesktop, true);
    assert.equal(added.y >= 10, true);
    assert.equal("size" in added, false);
    assert.equal(result.addedHiddenOnDesktop, 1);
  });

  test("hides desktop blocks that had no mobile widget, so mobile looks the same", () => {
    const blocks = [
      desktopText("kept", "hello", { x: 0, y: 0, width: 50, height: 10 }),
      desktopText("extra", "desktop only", {
        x: 0,
        y: 20,
        width: 50,
        height: 10,
      }),
    ];
    const result = mergeMobileWidgets(blocks, [mobileText("copy", "hello", 0)]);
    const extraEntry = result.mobileLayout.find(
      (entry) => entry.id === "extra",
    );

    assert.equal(extraEntry?.hidden, true);
    assert.equal(result.hiddenOnMobile, 1);
    const visible = resolveMobileLayout(
      result.blocks,
      result.mobileLayout,
    ).filter((widget) => !widget.hidden);
    assert.deepEqual(
      visible.map((widget) => widget.block.id),
      ["kept"],
    );
  });

  test("an edited copy becomes its own block", () => {
    const blocks = [
      desktopText("desk", "hello", { x: 0, y: 0, width: 50, height: 10 }),
    ];
    const result = mergeMobileWidgets(blocks, [
      mobileText("copy", "hello!", 0),
    ]);

    assert.equal(result.linked, 0);
    assert.equal(result.blocks.length, 2);
  });

  test("keeps the mobile order", () => {
    const result = mergeMobileWidgets(
      [],
      [mobileText("second", "b", 5), mobileText("first", "a", 1)],
    );
    assert.deepEqual(
      result.mobileLayout.map((entry) => entry.id),
      ["first", "second"],
    );
  });
});

describe("placeBlocksAtDesktopBottom", () => {
  test("puts two small blocks side by side under the content", () => {
    const [left, right] = placeBlocksAtDesktopBottom(
      [{ x: 0, y: 0, width: 100, height: 20, zIndex: 3 }],
      ["s", "s"],
    );
    assert.equal(left.y, right.y);
    assert.equal(left.y > 20, true);
    assert.equal(right.x > left.x, true);
    assert.equal(right.zIndex, 5);
  });

  test("never goes past the bottom of the canvas", () => {
    const [placed] = placeBlocksAtDesktopBottom(
      [{ x: 0, y: 0, width: 100, height: 95, zIndex: 0 }],
      ["l"],
    );
    assert.equal(placed.y + placed.height <= 100, true);
  });
});
