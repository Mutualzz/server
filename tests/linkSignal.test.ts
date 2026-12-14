import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  classifyBareLink,
  fileHostDomainFor,
} from "../src/util/fileHostDomains.ts";

describe("classifyBareLink", () => {
  test("counts a lone file-host link", () => {
    assert.deepEqual(classifyBareLink("https://mega.nz/file/abc#key", 0), [
      "mega.nz",
    ]);
  });

  test("counts a link in angle brackets with a few words", () => {
    assert.deepEqual(
      classifyBareLink("new pack <https://gofile.io/d/xyz>", 0),
      ["gofile.io"],
    );
  });

  test("counts a markdown link", () => {
    assert.deepEqual(
      classifyBareLink("[here](https://pixeldrain.com/u/abc)", 0),
      ["pixeldrain.com"],
    );
  });

  test("counts up to three links and returns each domain once", () => {
    assert.deepEqual(
      classifyBareLink(
        "https://mega.nz/a https://mega.nz/b https://catbox.moe/c",
        0,
      ),
      ["mega.nz", "catbox.moe"],
    );
  });

  test("ignores four or more links", () => {
    assert.equal(
      classifyBareLink(
        "https://mega.nz/a https://mega.nz/b https://mega.nz/c https://mega.nz/d",
        0,
      ),
      null,
    );
  });

  test("ignores a link inside a real sentence", () => {
    assert.equal(
      classifyBareLink(
        "here is the texture pack I talked about yesterday https://mega.nz/file/abc",
        0,
      ),
      null,
    );
  });

  test("ignores links that are not file hosts", () => {
    assert.equal(classifyBareLink("https://youtube.com/watch?v=abc", 0), null);
  });

  test("does not count general storage sites", () => {
    assert.equal(classifyBareLink("https://www.dropbox.com/s/abc", 0), null);
    assert.equal(
      classifyBareLink("https://drive.google.com/file/d/abc", 0),
      null,
    );
  });

  test("ignores messages with attachments", () => {
    assert.equal(classifyBareLink("https://mega.nz/file/abc", 1), null);
  });

  test("ignores empty content", () => {
    assert.equal(classifyBareLink(null, 0), null);
    assert.equal(classifyBareLink("", 0), null);
  });
});

describe("fileHostDomainFor", () => {
  test("matches subdomains", () => {
    assert.equal(
      fileHostDomainFor("download1234.mediafire.com"),
      "mediafire.com",
    );
    assert.equal(fileHostDomainFor("litter.catbox.moe"), "catbox.moe");
  });

  test("matches any top-level domain for wildcard entries", () => {
    assert.equal(fileHostDomainFor("bunkr.si"), "bunkr.*");
    assert.equal(fileHostDomainFor("cdn3.bunkr.ru"), "bunkr.*");
  });

  test("does not match lookalike names", () => {
    assert.equal(fileHostDomainFor("notmega.nz"), null);
    assert.equal(fileHostDomainFor("mega.nz.example.com"), null);
  });
});
