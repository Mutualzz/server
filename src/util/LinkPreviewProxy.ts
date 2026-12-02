import { HttpsProxyAgent } from "https-proxy-agent";
import { fetch as undiciFetch, ProxyAgent, Agent } from "undici";
import urlMetadata from "url-metadata";
import { isSafeFetchUrlAsync, safeLookup } from "./urlSafety";

const proxyUrl = process.env.LINK_PREVIEW_PROXY;

// For url-metadata (node-fetch): tunnels both http and https via CONNECT.
export const linkPreviewAgent = proxyUrl
  ? new HttpsProxyAgent(proxyUrl)
  : undefined;

const dispatcher = proxyUrl
  ? new ProxyAgent(proxyUrl)
  : new Agent({ connect: { lookup: safeLookup } });

interface LinkPreviewInit {
  method?: string;
  redirect?: "follow" | "manual" | "error";
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

// For plain fetches of user-posted URLs (HEAD checks).
export const linkPreviewFetch = (url: string, init: LinkPreviewInit = {}) =>
  undiciFetch(url, { ...init, dispatcher });

const MAX_PREVIEW_REDIRECTS = 5;
const PREVIEW_TIMEOUT_MS = 10_000;
const PREVIEW_USER_AGENT =
  "url-metadata (+https://www.npmjs.com/package/url-metadata)";

export const fetchPreviewSafely = async (
  url: string,
  init: Omit<LinkPreviewInit, "redirect"> = {},
) => {
  const signal = init.signal ?? AbortSignal.timeout(PREVIEW_TIMEOUT_MS);
  let current = url;

  for (let hop = 0; hop <= MAX_PREVIEW_REDIRECTS; hop++) {
    if (!(await isSafeFetchUrlAsync(current)))
      throw new Error("Unsafe preview URL");

    const response = await linkPreviewFetch(current, {
      ...init,
      signal,
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location)
      return response;

    await response.body?.cancel();
    current = new URL(location, current).toString();
  }

  throw new Error("Too many redirects");
};

export const fetchLinkMetadata = async (url: string) => {
  if (!linkPreviewAgent) return urlMetadata(url);

  const response = await fetchPreviewSafely(url, {
    headers: { "User-Agent": PREVIEW_USER_AGENT },
  });
  return urlMetadata("", {
    parseResponseObject: response as unknown as Response,
  });
};
