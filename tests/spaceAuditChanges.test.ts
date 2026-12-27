import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  toAuditMetadata,
  toAuditValue,
} from "../src/util/spaceAuditChanges.ts";

describe("toAuditValue", () => {
  test("turns bigints, dates and nested values into JSON-safe values", () => {
    const createdAt = new Date("2026-12-20T10:00:00.000Z");
    assert.deepEqual(
      toAuditValue({
        allow: 8n,
        createdAt,
        tags: [1n, "two"],
        missing: undefined,
      }),
      {
        allow: "8",
        createdAt: "2026-12-20T10:00:00.000Z",
        tags: ["1", "two"],
        missing: null,
      },
    );
  });
});

describe("diffAuditChanges", () => {
  test("lists only the keys that changed", () => {
    const changes = diffAuditChanges(
      { name: "General", topic: null, nsfw: false },
      { name: "Lobby", topic: null, nsfw: true },
    );
    assert.deepEqual(changes, [
      { key: "name", old: "General", new: "Lobby" },
      { key: "nsfw", old: false, new: true },
    ]);
  });

  test("treats a bigint and its string form as the same value", () => {
    assert.deepEqual(
      diffAuditChanges({ allow: "8" }, { allow: 8n }, ["allow"]),
      [],
    );
  });

  test("only looks at the given keys and skips timestamps", () => {
    const changes = diffAuditChanges(
      { name: "A", position: 1, updatedAt: new Date(0) },
      { name: "A", position: 2, updatedAt: new Date(1000) },
      ["name", "updatedAt"],
    );
    assert.deepEqual(changes, []);
  });

  test("compares nested objects by value", () => {
    assert.deepEqual(
      diffAuditChanges(
        { style: { color: "#fff" } },
        { style: { color: "#fff" } },
      ),
      [],
    );
  });
});

describe("created and deleted changes", () => {
  test("created entries have only new values", () => {
    assert.deepEqual(
      createdAuditChanges({ name: "Mods", hoist: false }, ["name", "hoist"]),
      [
        { key: "name", old: null, new: "Mods" },
        { key: "hoist", old: null, new: false },
      ],
    );
  });

  test("deleted entries have only old values", () => {
    assert.deepEqual(deletedAuditChanges({ name: "Mods" }, ["name"]), [
      { key: "name", old: "Mods", new: null },
    ]);
  });
});

describe("toAuditMetadata", () => {
  test("drops undefined values and converts the rest", () => {
    assert.deepEqual(
      toAuditMetadata({ roleId: 5n, roleName: "Mods", gone: undefined }),
      { roleId: "5", roleName: "Mods" },
    );
  });
});
