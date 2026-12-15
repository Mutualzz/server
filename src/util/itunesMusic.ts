import { createHash } from "node:crypto";
import type {
  APIProfileMusic,
  APIProfileMusicSearchArtist,
  APIProfileMusicSearchTrack,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  dedupeMusicTracks,
  rankMusicArtists,
  rankMusicTracks,
} from "./musicSearchRanking";
import { redis } from "./Redis";
import { isSafeFetchUrlAsync } from "./urlSafety";

interface ItunesTrack {
  wrapperType?: string;
  kind?: string;
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName?: string;
  previewUrl?: string;
  artworkUrl100?: string;
  trackViewUrl: string;
}

interface ItunesArtist {
  wrapperType?: string;
  artistType?: string;
  artistId: number;
  artistName: string;
  primaryGenreName?: string;
}

const ITUNES_CACHE_TTL_SECONDS = 6 * 60 * 60;
const SEARCH_POOL_SIZE = 200;
const ARTIST_POOL_SIZE = 10;
const ARTIST_RESULT_LIMIT = 4;
const ARTIST_TRACK_POOL_SIZE = 200;
const ARTIST_TRACK_LIMIT = 50;

const artworkUrl = (source?: string) =>
  source?.replace("100x100bb", "600x600bb").replace("100x100", "600x600") ??
  null;

const fetchItunes = async (url: string) => {
  if (!(await isSafeFetchUrlAsync(url)))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Invalid iTunes request",
    );

  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "follow",
  });

  if (
    response.url &&
    response.url !== url &&
    !(await isSafeFetchUrlAsync(response.url))
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Invalid iTunes request",
    );

  if (!response.ok)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Music search is temporarily unavailable",
    );

  const data = (await response.json()) as { results?: unknown[] };
  return data.results ?? [];
};

const fetchItunesCached = async <T>(url: string): Promise<T[]> => {
  const key = `itunes:${createHash("sha1").update(url).digest("hex")}`;
  const cached = await redis.get(key).catch(() => null);
  if (cached) {
    try {
      return JSON.parse(cached) as T[];
    } catch {
      await redis.del(key).catch(() => null);
    }
  }

  const results = (await fetchItunes(url)) as T[];
  await redis
    .set(key, JSON.stringify(results), "EX", ITUNES_CACHE_TTL_SECONDS)
    .catch(() => null);
  return results;
};

const isPlayableSong = (track: ItunesTrack) =>
  track.wrapperType === "track" &&
  (!track.kind || track.kind === "song") &&
  !!track.previewUrl;

export const searchItunesRawTracks = async (query: string, limit: number) => {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("term", query);
  url.searchParams.set("media", "music");
  url.searchParams.set("entity", "song");
  url.searchParams.set("limit", String(limit));

  return fetchItunesCached<ItunesTrack>(url.toString());
};

export const searchItunesTracks = async (query: string, limit: number) => {
  const results = await searchItunesRawTracks(query, SEARCH_POOL_SIZE);
  const tracks = results.filter(isPlayableSong).map(toMusicSearchTrack);
  return rankMusicTracks(tracks, query, limit);
};

export const searchItunesArtists = async (
  query: string,
): Promise<APIProfileMusicSearchArtist[]> => {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("term", query);
  url.searchParams.set("media", "music");
  url.searchParams.set("entity", "musicArtist");
  url.searchParams.set("attribute", "artistTerm");
  url.searchParams.set("limit", String(ARTIST_POOL_SIZE));

  const results = await fetchItunesCached<ItunesArtist>(url.toString());
  const artists = results
    .filter((artist) => artist.artistId && artist.artistName)
    .map((artist) => ({
      source: "itunes" as const,
      id: String(artist.artistId),
      name: artist.artistName,
      genre: artist.primaryGenreName ?? null,
    }));
  return rankMusicArtists(artists, query, ARTIST_RESULT_LIMIT);
};

export const lookupItunesArtistTracks = async (artistId: string) => {
  const url = new URL("https://itunes.apple.com/lookup");
  url.searchParams.set("id", artistId);
  url.searchParams.set("entity", "song");
  url.searchParams.set("limit", String(ARTIST_TRACK_POOL_SIZE));

  const results = await fetchItunesCached<ItunesTrack>(url.toString());
  return dedupeMusicTracks(
    results.filter(isPlayableSong).map(toMusicSearchTrack),
  ).slice(0, ARTIST_TRACK_LIMIT);
};

export const lookupItunesTrack = async (trackId: string) => {
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(trackId)}`;
  const results = (await fetchItunes(url)) as ItunesTrack[];
  return results[0] ?? null;
};

export const toMusicSearchTrack = (
  track: ItunesTrack,
): APIProfileMusicSearchTrack => ({
  source: "itunes",
  id: String(track.trackId),
  name: track.trackName,
  artists: track.artistName,
  album: track.collectionName ?? null,
  image: artworkUrl(track.artworkUrl100),
  previewUrl: track.previewUrl ?? null,
  trackUrl: track.trackViewUrl,
});

export const toProfileMusicFromItunesTrack = (
  track: ItunesTrack,
): APIProfileMusic => {
  if (!track.previewUrl)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This track has no preview available. Pick another song or upload an MP3.",
    );

  return {
    url: track.trackViewUrl,
    title: track.trackName,
    image: artworkUrl(track.artworkUrl100),
    authorName: track.artistName,
    previewUrl: track.previewUrl,
    musicTrack: {
      source: "itunes",
      id: String(track.trackId),
    },
  };
};
