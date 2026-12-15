export interface RankableTrack {
  name: string;
  artists: string;
  previewUrl?: string | null;
}

const EDITION_SUFFIX =
  /\s*[([](?:[^)\]]*\b(?:remaster(?:ed)?|deluxe|explicit|clean|mono|stereo|single version|album version)\b[^)\]]*)[)\]]\s*$/i;
const DASH_SUFFIX =
  /\s+-\s+(?:single|ep|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?)\s*$/i;

export const normalizeMusicText = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const baseTitle = (name: string) =>
  normalizeMusicText(name.replace(EDITION_SUFFIX, "").replace(DASH_SUFFIX, ""));

const textScore = (
  text: string,
  query: string,
  exact: number,
  prefix: number,
  contains: number,
) => {
  if (!text || !query) return 0;
  if (text === query) return exact;
  if (text.startsWith(query)) return prefix;
  if (` ${text} `.includes(` ${query} `)) return contains;
  if (text.includes(query)) return contains / 2;
  return 0;
};

const wordsOf = (value: string) => value.split(" ").filter(Boolean);

const hasWordStartingWith = (words: string[], prefix: string) =>
  words.some((word) => word.startsWith(prefix));

export const matchesTitleOrArtist = (track: RankableTrack, query: string) => {
  const queryWords = wordsOf(normalizeMusicText(query));
  if (queryWords.length === 0) return false;
  const trackWords = [
    ...wordsOf(normalizeMusicText(track.name)),
    ...wordsOf(normalizeMusicText(track.artists)),
  ];
  return queryWords.every((word) => hasWordStartingWith(trackWords, word));
};

export const scoreMusicTrack = (
  track: RankableTrack,
  query: string,
  sourceIndex: number,
) => {
  const normalizedQuery = normalizeMusicText(query);
  const queryWords = wordsOf(normalizedQuery);
  const name = baseTitle(track.name);
  const artist = normalizeMusicText(track.artists);
  const nameWords = wordsOf(name);
  const artistWords = wordsOf(artist);

  let score = 0;
  score += textScore(name, normalizedQuery, 100, 85, 60);
  score += textScore(artist, normalizedQuery, 90, 70, 45);

  if (
    queryWords.length > 1 &&
    (`${name} ${artist}`.includes(normalizedQuery) ||
      `${artist} ${name}`.includes(normalizedQuery))
  )
    score += 60;

  let titleMatches = 0;
  let artistMatches = 0;
  for (const word of queryWords) {
    if (nameWords.includes(word) || artistWords.includes(word)) score += 8;
    if (hasWordStartingWith(nameWords, word)) titleMatches += 1;
    if (hasWordStartingWith(artistWords, word)) artistMatches += 1;
  }
  if (titleMatches > 0 && artistMatches > 0) score += 100;

  return score - sourceIndex;
};

export const musicTrackDedupeKey = (track: RankableTrack) =>
  `${baseTitle(track.name)}|${normalizeMusicText(track.artists)}`;

export const dedupeMusicTracks = <T extends RankableTrack>(tracks: T[]) => {
  const seen = new Set<string>();
  return tracks.filter((track) => {
    const key = musicTrackDedupeKey(track);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const rankMusicTracks = <T extends RankableTrack>(
  tracks: T[],
  query: string,
  limit: number,
) => {
  const playable = tracks.filter(
    (track) => !!track.previewUrl && matchesTitleOrArtist(track, query),
  );
  const scored = playable.map((track, index) => ({
    track,
    score: scoreMusicTrack(track, query, index),
  }));
  scored.sort((first, second) => second.score - first.score);
  return dedupeMusicTracks(scored.map((entry) => entry.track)).slice(0, limit);
};

export const rankMusicArtists = <T extends { name: string }>(
  artists: T[],
  query: string,
  limit: number,
) => {
  const normalizedQuery = normalizeMusicText(query);
  return artists
    .map((artist, index) => {
      const name = normalizeMusicText(artist.name);
      const nameScore =
        textScore(name, normalizedQuery, 100, 50, 30) ||
        (name && ` ${normalizedQuery} `.includes(` ${name} `) ? 40 : 0);
      return { artist, score: nameScore ? nameScore - index : 0 };
    })
    .filter((entry) => entry.score > 0)
    .sort((first, second) => second.score - first.score)
    .slice(0, limit)
    .map((entry) => entry.artist);
};
