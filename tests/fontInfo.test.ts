import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectFontLicense,
  isEmbeddingRestricted,
} from "../src/util/fontInfo.ts";

test("detects open licenses from the license text", () => {
  assert.equal(
    detectFontLicense(
      "This Font Software is licensed under the SIL Open Font License, Version 1.1.",
      null,
    ),
    "ofl",
  );
  assert.equal(
    detectFontLicense("Licensed under the Apache License, Version 2.0", null),
    "apache",
  );
  assert.equal(detectFontLicense("Ubuntu Font Licence 1.0", null), "ufl");
});

test("detects open licenses from the license URL alone", () => {
  assert.equal(detectFontLicense(null, "https://openfontlicense.org"), "ofl");
  assert.equal(
    detectFontLicense(null, "https://www.apache.org/licenses/LICENSE-2.0"),
    "apache",
  );
  assert.equal(
    detectFontLicense(
      null,
      "https://creativecommons.org/publicdomain/zero/1.0/",
    ),
    "cc0",
  );
});

test("unknown when the font says nothing or names a commercial license", () => {
  assert.equal(detectFontLicense(null, null), "unknown");
  assert.equal(
    detectFontLicense(
      "This font is licensed for desktop use only. Web use requires a separate license.",
      "https://example-foundry.com/eula",
    ),
    "unknown",
  );
});

test("restricted only when no less restrictive embedding bit is set", () => {
  assert.equal(isEmbeddingRestricted(undefined), false);
  assert.equal(isEmbeddingRestricted({}), false);
  assert.equal(isEmbeddingRestricted({ noEmbedding: true }), true);
  assert.equal(
    isEmbeddingRestricted({ noEmbedding: true, viewOnly: true }),
    false,
  );
  assert.equal(
    isEmbeddingRestricted({ noEmbedding: true, editable: true }),
    false,
  );
});
