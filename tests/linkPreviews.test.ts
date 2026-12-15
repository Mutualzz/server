import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { APIMessageEmbed } from "@mutualzz/types";
import {
  type LinkImageResult,
  isAdultSiteUrl,
  isTrustedKlipyEmbed,
  isVideoUrl,
  screenLinkEmbeds,
} from "../src/util/nsfwScan/linkPreviews.ts";

const richEmbed = (extra: Partial<APIMessageEmbed> = {}): APIMessageEmbed => ({
  type: "rich",
  url: "https://example.com/article",
  title: "An article",
  description: "Some text",
  image: "https://example.com/cover.jpg",
  ...extra,
});

const gifEmbed = (extra: Partial<APIMessageEmbed> = {}): APIMessageEmbed => ({
  type: "gifv",
  url: "https://gifs.example/view/1",
  media: "https://gifs.example/1.mp4",
  image: "https://gifs.example/1.gif",
  ...extra,
});

const checker = (results: Record<string, LinkImageResult>) => {
  const checked: string[] = [];
  const checkImage = async (url: string) => {
    checked.push(url);
    return results[url] ?? "clean";
  };
  return { checked, checkImage };
};

describe("isVideoUrl", () => {
  test("matches video file paths, ignoring the query", () => {
    assert.equal(isVideoUrl("https://cdn.example/clip.mp4?token=1"), true);
    assert.equal(isVideoUrl("https://cdn.example/clip.webm"), true);
    assert.equal(isVideoUrl("https://cdn.example/picture.gif"), false);
    assert.equal(isVideoUrl("https://cdn.example/watch?file=clip.mp4"), false);
  });
});

describe("isAdultSiteUrl", () => {
  test("matches the adult site and its subdomains only", () => {
    assert.equal(isAdultSiteUrl("https://www.redgifs.com/watch/abc"), true);
    assert.equal(isAdultSiteUrl("https://redgifs.com/watch/abc"), true);
    assert.equal(isAdultSiteUrl("https://notredgifs.com/watch/abc"), false);
    assert.equal(isAdultSiteUrl(undefined), false);
  });
});

const klipyEmbed = (extra: Partial<APIMessageEmbed> = {}): APIMessageEmbed => ({
  type: "gifv",
  url: "https://klipy.com/gifs/monday-mood-14",
  media: "https://static.klipy.com/ii/abc/1.mp4",
  mediaSmall: "https://static.klipy.com/ii/abc/2.mp4",
  image: "https://static.klipy.com/ii/abc/1.gif",
  ...extra,
});

describe("isTrustedKlipyEmbed", () => {
  test("trusts KLIPY GIFs whose media is all on KLIPY", () => {
    assert.equal(isTrustedKlipyEmbed(klipyEmbed()), true);
    assert.equal(isTrustedKlipyEmbed(klipyEmbed({ mediaSmall: null })), true);
  });

  test("refuses media hosted elsewhere or lookalike hosts", () => {
    assert.equal(
      isTrustedKlipyEmbed(klipyEmbed({ image: "https://example.com/1.gif" })),
      false,
    );
    assert.equal(
      isTrustedKlipyEmbed(
        klipyEmbed({ media: "https://static.notklipy.com/1.mp4" }),
      ),
      false,
    );
    assert.equal(
      isTrustedKlipyEmbed(
        klipyEmbed({ image: "http://static.klipy.com/ii/abc/1.gif" }),
      ),
      false,
    );
  });

  test("refuses other pages and embed types", () => {
    assert.equal(
      isTrustedKlipyEmbed(klipyEmbed({ url: "https://klipy.com/about" })),
      false,
    );
    assert.equal(
      isTrustedKlipyEmbed(klipyEmbed({ url: "https://evil.example/gifs/a" })),
      false,
    );
    assert.equal(isTrustedKlipyEmbed(klipyEmbed({ type: "rich" })), false);
  });
});

describe("screenLinkEmbeds", () => {
  test("keeps KLIPY GIFs without checking their images", async () => {
    const { checked, checkImage } = checker({
      "https://static.klipy.com/ii/abc/1.gif": "unreadable",
    });
    const embeds = [klipyEmbed()];
    assert.deepEqual(
      await screenLinkEmbeds(embeds, { nsfwPlace: false, checkImage }),
      embeds,
    );
    assert.deepEqual(checked, []);
  });

  test("keeps clean previews untouched", async () => {
    const { checkImage } = checker({});
    const embeds = [richEmbed()];
    assert.deepEqual(
      await screenLinkEmbeds(embeds, { nsfwPlace: false, checkImage }),
      embeds,
    );
  });

  test("drops the image but keeps the card when the image is flagged", async () => {
    const { checkImage } = checker({
      "https://example.com/cover.jpg": "flagged",
    });
    const [screened] = await screenLinkEmbeds([richEmbed()], {
      nsfwPlace: false,
      checkImage,
    });
    assert.equal(screened.image, null);
    assert.equal(screened.title, "An article");
  });

  test("drops media when the scanner is down", async () => {
    const { checkImage } = checker({
      "https://example.com/cover.jpg": "unavailable",
    });
    const [screened] = await screenLinkEmbeds([richEmbed()], {
      nsfwPlace: false,
      checkImage,
    });
    assert.equal(screened.image, null);
  });

  test("drops a card with nothing left after its image is removed", async () => {
    const { checkImage } = checker({
      "https://example.com/cover.jpg": "flagged",
    });
    const screened = await screenLinkEmbeds(
      [richEmbed({ title: null, description: undefined })],
      { nsfwPlace: false, checkImage },
    );
    assert.deepEqual(screened, []);
  });

  test("drops a GIF preview whose poster is flagged", async () => {
    const { checkImage } = checker({ "https://gifs.example/1.gif": "flagged" });
    assert.deepEqual(
      await screenLinkEmbeds([gifEmbed()], { nsfwPlace: false, checkImage }),
      [],
    );
  });

  test("keeps a video only when a poster image was checked clean", async () => {
    const { checked, checkImage } = checker({});
    const [screened] = await screenLinkEmbeds([gifEmbed()], {
      nsfwPlace: false,
      checkImage,
    });
    assert.equal(screened.media, "https://gifs.example/1.mp4");
    assert.deepEqual(checked, ["https://gifs.example/1.gif"]);
  });

  test("drops a video without a checkable poster", async () => {
    const { checkImage } = checker({});
    const screened = await screenLinkEmbeds(
      [gifEmbed({ image: "https://gifs.example/1.mp4" })],
      { nsfwPlace: false, checkImage },
    );
    assert.deepEqual(screened, []);
  });

  test("drops an unreadable image but keeps readable ones", async () => {
    const { checkImage } = checker({
      "https://example.com/thumb.jpg": "unreadable",
    });
    const [screened] = await screenLinkEmbeds(
      [richEmbed({ thumbnail: "https://example.com/thumb.jpg" })],
      { nsfwPlace: false, checkImage },
    );
    assert.equal(screened.image, "https://example.com/cover.jpg");
    assert.equal(screened.thumbnail, null);
  });

  test("drops adult site previews without checking them", async () => {
    const { checked, checkImage } = checker({});
    const screened = await screenLinkEmbeds(
      [gifEmbed({ url: "https://www.redgifs.com/watch/abc" })],
      { nsfwPlace: false, checkImage },
    );
    assert.deepEqual(screened, []);
    assert.deepEqual(checked, []);
  });

  test("marks previews in NSFW places without checking them", async () => {
    const { checked, checkImage } = checker({});
    const [screened] = await screenLinkEmbeds([richEmbed()], {
      nsfwPlace: true,
      checkImage,
    });
    assert.equal(screened.nsfw, true);
    assert.equal(screened.image, "https://example.com/cover.jpg");
    assert.deepEqual(checked, []);
  });
});
