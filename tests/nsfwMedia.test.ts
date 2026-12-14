import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { APIAttachment } from "@mutualzz/types";
import { stripNsfwMessageMedia } from "../src/util/nsfwMedia.ts";

const attachment = (
  id: string,
  extra: Partial<APIAttachment> = {},
): APIAttachment => ({
  id,
  filename: `${id}.png`,
  size: 10,
  contentType: "image/png",
  url: `https://cdn.example/attachments/1/${id}.png`,
  ...extra,
});

const message = (attachments: APIAttachment[]) => ({
  authorId: "100",
  attachments,
  embeds: [],
});

describe("stripNsfwMessageMedia", () => {
  test("drops NSFW media and blanks media under review for other viewers", () => {
    const stripped = stripNsfwMessageMedia(
      message([
        attachment("clean"),
        attachment("marked", { nsfw: true }),
        attachment("held", { nsfwStatus: "review" }),
      ]),
      "200",
    );

    assert.deepEqual(
      stripped.attachments?.map((item) => [item.id, item.url]),
      [
        ["clean", "https://cdn.example/attachments/1/clean.png"],
        ["held", ""],
      ],
    );
    assert.equal(stripped.attachments?.[1]?.nsfwStatus, "review");
  });

  test("keeps everything for the uploader", () => {
    const original = message([
      attachment("marked", { nsfw: true }),
      attachment("held", { nsfwStatus: "review" }),
    ]);

    assert.deepEqual(stripNsfwMessageMedia(original, "100"), original);
  });

  test("hides media still being checked from everyone but the uploader", () => {
    const original = message([
      attachment("checking", { nsfwStatus: "pending" }),
      attachment("held", { nsfwStatus: "review" }),
    ]);
    const forNsfwViewer = stripNsfwMessageMedia(original, "200", true);

    assert.deepEqual(
      forNsfwViewer.attachments?.map((item) => [item.id, item.url]),
      [
        ["checking", ""],
        ["held", "https://cdn.example/attachments/1/held.png"],
      ],
    );
    assert.deepEqual(stripNsfwMessageMedia(original, "100", false), original);
  });

  test("leaves removed stubs as they are", () => {
    const removed = attachment("gone", { url: "", nsfwStatus: "removed" });
    const stripped = stripNsfwMessageMedia(message([removed]), "200");

    assert.deepEqual(stripped.attachments, [removed]);
  });
});
