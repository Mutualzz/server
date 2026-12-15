import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dedupeMusicTracks,
  normalizeMusicText,
  rankMusicArtists,
  rankMusicTracks,
} from "../src/util/musicSearchRanking.ts";

const track = (
  name: string,
  artists: string,
  album = "",
  previewUrl = "x",
) => ({
  name,
  artists,
  album,
  previewUrl,
});

test("text is lowercased, accents are dropped and symbols become spaces", () => {
  assert.equal(normalizeMusicText("Beyoncé & Jay-Z!"), "beyonce and jay z");
});

test("an exact title match beats a popular track that only mentions the word", () => {
  const ranked = rankMusicTracks(
    [
      track("Love Story (Midnight Mix)", "Big Star", "Love Songs"),
      track("Midnight", "Small Artist"),
    ],
    "midnight",
    10,
  );
  assert.equal(ranked[0].artists, "Small Artist");
});

test("artist name plus title finds the right track", () => {
  const ranked = rankMusicTracks(
    [
      track("Echoes", "Someone Else"),
      track("Echoes", "Nova Lane"),
      track("Nova", "Echoes Band"),
    ],
    "nova lane echoes",
    10,
  );
  assert.equal(ranked[0].artists, "Nova Lane");
});

test("tracks without a preview are left out", () => {
  const ranked = rankMusicTracks([track("Song", "Artist", "", "")], "song", 10);
  assert.equal(ranked.length, 0);
});

test("single and remaster copies of the same song are merged", () => {
  const deduped = dedupeMusicTracks([
    track("Echoes", "Nova Lane"),
    track("Echoes - Single", "Nova Lane"),
    track("Echoes (2024 Remastered)", "Nova Lane"),
    track("Echoes", "Someone Else"),
  ]);
  assert.equal(deduped.length, 2);
});

test("artists that don't match the search are dropped and exact names come first", () => {
  const ranked = rankMusicArtists(
    [
      { name: "Nova Lane Tribute" },
      { name: "Unrelated" },
      { name: "Nova Lane" },
    ],
    "nova lane",
    4,
  );
  assert.deepEqual(
    ranked.map((artist) => artist.name),
    ["Nova Lane", "Nova Lane Tribute"],
  );
});

test("an artist named inside a longer search still shows up", () => {
  const ranked = rankMusicArtists(
    [{ name: "Nova Lane" }],
    "nova lane echoes",
    4,
  );
  assert.equal(ranked.length, 1);
});

test("remixes stay separate from the original song", () => {
  const deduped = dedupeMusicTracks([
    track("Echoes", "Nova Lane"),
    track("Echoes (Night Remix)", "Nova Lane"),
  ]);
  assert.equal(deduped.length, 2);
});

test("a song that only matches through its album is left out", () => {
  const ranked = rankMusicTracks(
    [
      track("Other Song", "Someone", "Midnight Album"),
      track("Midnight", "Nova Lane"),
    ],
    "midnight",
    10,
  );
  assert.deepEqual(
    ranked.map((result) => result.name),
    ["Midnight"],
  );
});

test("every word has to be in the title or the artist", () => {
  const ranked = rankMusicTracks(
    [track("Echoes", "Nova Lane"), track("Echoes", "Someone Else")],
    "nova echoes",
    10,
  );
  assert.deepEqual(
    ranked.map((result) => result.artists),
    ["Nova Lane"],
  );
});

test("a half-typed last word still matches", () => {
  const ranked = rankMusicTracks(
    [track("Blinding Lights", "The Weeknd")],
    "blinding li",
    10,
  );
  assert.equal(ranked.length, 1);
});

test("the real artist beats covers that put the artist in the title", () => {
  const ranked = rankMusicTracks(
    [
      track("Nova Lane Echoes (Cover)", "Cover Band"),
      track("Echoes", "Nova Lane"),
    ],
    "nova lane echoes",
    10,
  );
  assert.equal(ranked[0].artists, "Nova Lane");
});
