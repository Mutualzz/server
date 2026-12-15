import type { APIMessageEmbed } from "@mutualzz/types";
import { createHash } from "node:crypto";
import { fetchExternalImage } from "../externalImage.ts";
import { redis } from "../Redis.ts";
import { type CheckLinkImage, screenLinkEmbeds } from "./linkPreviews.ts";
import { scoreImageBuffer } from "./uploadCheck.ts";
import { Logger } from "@mutualzz/logger";

const logger = new Logger({ tag: "LinkPreviewCheck " });

const VERDICT_CACHE_SECONDS = 24 * 60 * 60;

const verdictCacheKey = (url: string) =>
  `nsfw-link:${createHash("sha256").update(url).digest("hex")}`;

export const checkLinkImage: CheckLinkImage = async (url) => {
  const cacheKey = verdictCacheKey(url);
  const cached = await redis.get(cacheKey).catch(() => null);
  if (cached === "clean" || cached === "flagged") return cached;

  let buffer: Buffer;
  try {
    buffer = Buffer.from(await fetchExternalImage(url));
  } catch (error) {
    logger.warn(`Could not fetch link image ${url}: ${String(error)}`);
    return "unreadable";
  }

  const { verdict } = await scoreImageBuffer(buffer, "link preview");
  if (verdict === "unavailable" || verdict === "unreadable") return verdict;

  const result = verdict === "clean" ? "clean" : "flagged";
  await redis
    .set(cacheKey, result, "EX", VERDICT_CACHE_SECONDS)
    .catch(() => undefined);
  return result;
};

export const screenEmbeds = (embeds: APIMessageEmbed[], nsfwPlace: boolean) =>
  screenLinkEmbeds(embeds, { nsfwPlace, checkImage: checkLinkImage });
