import { redis } from "./Redis";

const SPOTIFY_TITLE_TTL_SECONDS = 24 * 60 * 60;
const SPOTIFY_MISSING_TTL_SECONDS = 60 * 60;
const SPOTIFY_OEMBED_TIMEOUT_MS = 5000;

export const SPOTIFY_ENTITY_URL_REGEX =
  /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2,4})?\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]{22})(?:[/?#].*)?$/i;

export const fetchSpotifyTitle = async (url: string) => {
  const match = url.trim().match(SPOTIFY_ENTITY_URL_REGEX);
  if (!match) return null;
  const [, type, id] = match;
  const key = `spotify:title:${type.toLowerCase()}:${id}`;

  const cached = await redis.get(key).catch(() => null);
  if (cached !== null) return cached || null;

  const canonicalUrl = `https://open.spotify.com/${type.toLowerCase()}/${id}`;
  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;

  let title: string | null = null;
  try {
    const response = await fetch(oembedUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(SPOTIFY_OEMBED_TIMEOUT_MS),
    });
    if (response.ok) {
      const data = (await response.json()) as { title?: unknown };
      if (typeof data.title === "string" && data.title.trim())
        title = data.title.trim().slice(0, 200);
    } else if (response.status >= 500 || response.status === 429) {
      return null;
    }
  } catch {
    return null;
  }

  await redis
    .set(
      key,
      title ?? "",
      "EX",
      title ? SPOTIFY_TITLE_TTL_SECONDS : SPOTIFY_MISSING_TTL_SECONDS,
    )
    .catch(() => null);
  return title;
};
