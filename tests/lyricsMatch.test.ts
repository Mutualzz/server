import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pickSyncedLyrics } from "../src/util/lyricsMatch.ts";

const candidate = (
  duration: number | null,
  syncedLyrics: string | null,
  trackName = "Ire",
  artistName = "Peace in Death",
) => ({ trackName, artistName, duration, syncedLyrics });

const pick = (candidates: ReturnType<typeof candidate>[]) =>
  pickSyncedLyrics(candidates, "Ire", "Peace in Death", 202);

describe("pickSyncedLyrics", () => {
  test("accepts a version a few seconds longer", () => {
    assert.equal(
      pick([candidate(174, "short"), candidate(207, "long")]),
      "long",
    );
  });

  test("prefers the closest duration", () => {
    assert.equal(pick([candidate(207, "far"), candidate(204, "near")]), "near");
  });

  test("ignores versions with a very different length", () => {
    assert.equal(pick([candidate(209, "other")]), null);
  });

  test("ignores entries without synced lyrics or a duration", () => {
    assert.equal(pick([candidate(202, null), candidate(null, "text")]), null);
  });

  test("ignores other songs and artists", () => {
    assert.equal(
      pick([
        candidate(202, "song", "Ire (Remix)"),
        candidate(202, "artist", "Ire", "Parkway Drive"),
      ]),
      null,
    );
  });

  test("ignores case and punctuation, and keeps other alphabets", () => {
    assert.equal(
      pickSyncedLyrics(
        [candidate(370, "text", "…And I Return to Nothingness", "LORNA SHORE")],
        "...and i return to nothingness",
        "Lorna Shore",
        365,
      ),
      "text",
    );
    assert.equal(
      pickSyncedLyrics(
        [candidate(106, "wrong", "Без тебя", "Kouru")],
        "С тобой",
        "Kouru",
        106,
      ),
      null,
    );
  });
});
