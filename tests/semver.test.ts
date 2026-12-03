import assert from "node:assert/strict";
import { test } from "node:test";
import { semverGte } from "../src/util/semver.ts";

test("plain versions compare by their numbers", () => {
  assert.equal(semverGte("6.38.1", "6.38.0"), true);
  assert.equal(semverGte("6.38.0", "6.38.0"), true);
  assert.equal(semverGte("6.9.0", "6.10.0"), false);
});

test("a pre-release comes before its release", () => {
  assert.equal(semverGte("7.0.0-beta.3", "7.0.0"), false);
  assert.equal(semverGte("7.0.0", "7.0.0-beta.3"), true);
  assert.equal(semverGte("7.0.0-beta.3", "6.38.0"), true);
});

test("pre-releases compare identifier by identifier", () => {
  assert.equal(semverGte("7.0.0-beta.10", "7.0.0-beta.9"), true);
  assert.equal(semverGte("7.0.0-beta.2", "7.0.0-beta.2"), true);
  assert.equal(semverGte("7.0.0-alpha.5", "7.0.0-beta.1"), false);
  assert.equal(semverGte("7.0.0-beta", "7.0.0-beta.1"), false);
  assert.equal(semverGte("7.0.0-beta.1", "7.0.0-1"), true);
});

test("broken versions never pass", () => {
  assert.equal(semverGte("seven", "6.0.0"), false);
  assert.equal(semverGte("7.0.0", "latest"), false);
});
