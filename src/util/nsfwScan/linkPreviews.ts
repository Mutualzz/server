import type { APIMessageEmbed } from "@mutualzz/types";

export type LinkImageResult =
  | "clean"
  | "flagged"
  | "unavailable"
  | "unreadable";
export type CheckLinkImage = (url: string) => Promise<LinkImageResult>;

interface ScreenOptions {
  nsfwPlace: boolean;
  checkImage: CheckLinkImage;
}

const MEDIA_FIELDS = ["image", "media", "mediaSmall", "thumbnail"] as const;
const VIDEO_PATH = /\.(mp4|webm|mov|m4v)$/i;
const ADULT_SITE_HOST = /(^|\.)redgifs\.com$/i;
const KLIPY_HOST = /(^|\.)klipy\.com$/i;
const KLIPY_GIF_PATH = /^\/gifs\/[^/]+\/?$/;

const parseUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

export const isVideoUrl = (value: string) => {
  const parsed = parseUrl(value);
  return VIDEO_PATH.test(parsed ? parsed.pathname : value);
};

export const isAdultSiteUrl = (value: string | undefined) => {
  if (!value) return false;
  const parsed = parseUrl(value);
  return parsed ? ADULT_SITE_HOST.test(parsed.hostname) : false;
};

const isKlipyHost = (value: string) => {
  const parsed = parseUrl(value);
  return parsed?.protocol === "https:" && KLIPY_HOST.test(parsed.hostname);
};

export const isTrustedKlipyEmbed = (embed: APIMessageEmbed) => {
  if (embed.type !== "gifv" || !embed.url) return false;
  const page = parseUrl(embed.url);
  if (!page || !isKlipyHost(embed.url) || !KLIPY_GIF_PATH.test(page.pathname))
    return false;

  return MEDIA_FIELDS.every((field) => {
    const value = embed[field];
    return !value || isKlipyHost(value);
  });
};

const hasCard = (embed: APIMessageEmbed) =>
  embed.type !== "gifv" &&
  Boolean(
    embed.title ||
    embed.description ||
    embed.spotify ||
    embed.youtube ||
    embed.apple,
  );

const hasMedia = (embed: APIMessageEmbed) =>
  MEDIA_FIELDS.some((field) => Boolean(embed[field]));

const keepIfUseful = (embed: APIMessageEmbed) =>
  hasMedia(embed) || hasCard(embed) ? embed : null;

const withoutMedia = (embed: APIMessageEmbed): APIMessageEmbed => ({
  ...embed,
  image: null,
  media: null,
  mediaSmall: null,
  thumbnail: null,
});

const screenEmbed = async (
  embed: APIMessageEmbed,
  checkImage: CheckLinkImage,
): Promise<APIMessageEmbed | null> => {
  const mediaUrls = [
    ...new Set(
      MEDIA_FIELDS.map((field) => embed[field]).filter(
        (value): value is string => Boolean(value),
      ),
    ),
  ];
  if (mediaUrls.length === 0) return embed;

  const imageUrls = mediaUrls.filter((value) => !isVideoUrl(value));
  const results = await Promise.all(imageUrls.map(checkImage));

  if (
    results.some((result) => result === "flagged" || result === "unavailable")
  )
    return keepIfUseful(withoutMedia(embed));

  const cleanImages = new Set(
    imageUrls.filter((_value, index) => results[index] === "clean"),
  );
  const hasCheckedPoster = cleanImages.size > 0;

  const screened: APIMessageEmbed = { ...embed };
  for (const field of MEDIA_FIELDS) {
    const value = embed[field];
    if (!value) continue;
    const keep = isVideoUrl(value) ? hasCheckedPoster : cleanImages.has(value);
    if (!keep) screened[field] = null;
  }

  return keepIfUseful(screened);
};

export const screenLinkEmbeds = async (
  embeds: APIMessageEmbed[],
  { nsfwPlace, checkImage }: ScreenOptions,
): Promise<APIMessageEmbed[]> => {
  if (nsfwPlace) return embeds.map((embed) => ({ ...embed, nsfw: true }));

  const screened = await Promise.all(
    embeds.map((embed) =>
      isAdultSiteUrl(embed.url)
        ? null
        : isTrustedKlipyEmbed(embed)
          ? embed
          : screenEmbed(embed, checkImage),
    ),
  );
  return screened.filter((embed): embed is APIMessageEmbed => embed !== null);
};
