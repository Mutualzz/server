import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, describe, mock, test } from "node:test";
import {
  checkArachnid,
  hasNcmecCredentials,
  reportToNCMEC,
} from "../src/util/contentSafety.ts";
import {
  decryptFromQuarantine,
  encryptForQuarantine,
} from "../src/util/quarantineCrypto.ts";

interface RecordedRequest {
  path: string;
  body: string;
}

const ncmecResponse = (body: string, status = 200) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status });

const successByStep: Record<string, () => Response> = {
  submit: () =>
    ncmecResponse(
      "<reportResponse><responseCode>0</responseCode><reportId>4242</reportId></reportResponse>",
    ),
  upload: () =>
    ncmecResponse(
      "<reportResponse><responseCode>0</responseCode><reportId>4242</reportId><fileId>file-abc</fileId></reportResponse>",
    ),
  fileinfo: () =>
    ncmecResponse(
      "<reportResponse><responseCode>0</responseCode><reportId>4242</reportId></reportResponse>",
    ),
  finish: () =>
    ncmecResponse(
      "<reportDoneResponse><responseCode>0</responseCode><reportId>4242</reportId></reportDoneResponse>",
    ),
  retract: () =>
    ncmecResponse(
      "<reportResponse><responseCode>0</responseCode><reportId>4242</reportId></reportResponse>",
    ),
};

const mockNcmec = (failingStep?: string, failure?: () => Response) => {
  const requests: RecordedRequest[] = [];
  mock.method(
    globalThis,
    "fetch",
    async (url: string | URL, init?: RequestInit) => {
      const path = String(url).split("/").pop() ?? "";
      const body =
        typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      requests.push({ path, body });
      if (path === failingStep && failure) return failure();
      return successByStep[path]();
    },
  );
  return requests;
};

const reportInput = {
  userId: "100",
  username: "uploader",
  email: "uploader@example.com",
  ipAddress: "203.0.113.5",
  uploadedAt: "2026-12-11T10:00:00.000Z",
  buffer: Buffer.from("test-bytes"),
  filename: "upload.png",
};

afterEach(() => mock.restoreAll());

describe("reportToNCMEC", () => {
  test("runs submit, upload, fileinfo and finish and returns the report id", async () => {
    const requests = mockNcmec();

    const reportId = await reportToNCMEC({
      ...reportInput,
      additionalInfo: "Uploaded in Mutualzz space 7.",
    });

    assert.equal(reportId, "4242");
    assert.deepEqual(
      requests.map((request) => request.path),
      ["submit", "upload", "fileinfo", "finish"],
    );

    const submitBody = requests[0].body;
    assert.match(
      submitBody,
      /<incidentSummary>\s*<incidentType>Child Pornography \(possession, manufacture, and distribution\)<\/incidentType>/,
    );
    assert.match(
      submitBody,
      /<personOrUserReportedPerson><email>uploader@example\.com<\/email><\/personOrUserReportedPerson>/,
    );
    assert.match(submitBody, /<eventName>Upload<\/eventName>/);
    assert.match(
      submitBody,
      /<additionalInfo>Uploaded in Mutualzz space 7\.<\/additionalInfo>/,
    );

    assert.match(requests[2].body, /<fileDetails>/);
    assert.match(requests[2].body, /<fileId>file-abc<\/fileId>/);
    assert.match(requests[2].body, /<fileViewedByEsp>false<\/fileViewedByEsp>/);
    assert.equal(requests[3].body, "id=4242");
  });

  test("leaves additionalInfo out when there is no context", async () => {
    const requests = mockNcmec();
    await reportToNCMEC(reportInput);
    assert.doesNotMatch(requests[0].body, /additionalInfo/);
  });

  test("escapes user-controlled values in the XML", async () => {
    const requests = mockNcmec();
    await reportToNCMEC({ ...reportInput, username: "<script>&" });
    assert.match(
      requests[0].body,
      /<screenName>&lt;script&gt;&amp;<\/screenName>/,
    );
  });

  for (const failingStep of ["upload", "fileinfo", "finish"]) {
    test(`retracts the open report when ${failingStep} fails`, async () => {
      const requests = mockNcmec(failingStep, () =>
        ncmecResponse(
          "<reportResponse><responseCode>3000</responseCode><responseDescription>Error</responseDescription></reportResponse>",
        ),
      );

      await assert.rejects(reportToNCMEC(reportInput), new RegExp(failingStep));

      const retract = requests.at(-1);
      assert.equal(retract?.path, "retract");
      assert.equal(retract?.body, "id=4242");
    });
  }

  test("does not retract when submit fails, since no report was opened", async () => {
    const requests = mockNcmec("submit", () =>
      ncmecResponse(
        "<reportResponse><responseCode>2000</responseCode></reportResponse>",
      ),
    );

    await assert.rejects(reportToNCMEC(reportInput), /submit/);
    assert.deepEqual(
      requests.map((request) => request.path),
      ["submit"],
    );
  });

  test("treats an HTTP error as a failure even with a success code", async () => {
    mockNcmec("finish", () =>
      ncmecResponse(
        "<reportDoneResponse><responseCode>0</responseCode></reportDoneResponse>",
        500,
      ),
    );

    await assert.rejects(reportToNCMEC(reportInput), /finish failed \(500\)/);
  });

  test("still throws the original error when retract also fails", async () => {
    const requests: string[] = [];
    mock.method(globalThis, "fetch", async (url: string | URL) => {
      const path = String(url).split("/").pop() ?? "";
      requests.push(path);
      if (path === "retract") throw new Error("network down");
      if (path === "upload")
        return ncmecResponse(
          "<reportResponse><responseCode>3000</responseCode></reportResponse>",
        );
      return successByStep[path]();
    });

    await assert.rejects(reportToNCMEC(reportInput), /upload/);
    assert.deepEqual(requests, ["submit", "upload", "retract"]);
  });
});

describe("hasNcmecCredentials", () => {
  const originalUser = process.env.NCMEC_USER;
  const originalPass = process.env.NCMEC_PASS;

  afterEach(() => {
    process.env.NCMEC_USER = originalUser;
    process.env.NCMEC_PASS = originalPass;
    if (originalUser === undefined) delete process.env.NCMEC_USER;
    if (originalPass === undefined) delete process.env.NCMEC_PASS;
  });

  test("is false while either value is missing", () => {
    delete process.env.NCMEC_USER;
    process.env.NCMEC_PASS = "secret";
    assert.equal(hasNcmecCredentials(), false);

    process.env.NCMEC_USER = "user";
    delete process.env.NCMEC_PASS;
    assert.equal(hasNcmecCredentials(), false);

    process.env.NCMEC_PASS = "";
    assert.equal(hasNcmecCredentials(), false);
  });

  test("is true once both are set", () => {
    process.env.NCMEC_USER = "user";
    process.env.NCMEC_PASS = "secret";
    assert.equal(hasNcmecCredentials(), true);
  });
});

describe("checkArachnid fails closed", () => {
  test("matches a csam classification", async () => {
    mock.method(globalThis, "fetch", async () =>
      Response.json({ classification: "csam", match_type: "exact" }),
    );
    assert.equal(await checkArachnid(Buffer.from("x"), "image/png"), true);
  });

  test("matches a harmful-abusive-material classification", async () => {
    mock.method(globalThis, "fetch", async () =>
      Response.json({
        classification: "harmful-abusive-material",
        match_type: "near",
      }),
    );
    assert.equal(await checkArachnid(Buffer.from("x"), "image/png"), true);
  });

  test("returns false only for no-known-match", async () => {
    mock.method(globalThis, "fetch", async () =>
      Response.json({ classification: "no-known-match", match_type: null }),
    );
    assert.equal(await checkArachnid(Buffer.from("x"), "image/png"), false);
  });

  test("throws on an error status", async () => {
    mock.method(globalThis, "fetch", async () =>
      Response.json({ detail: "Invalid credentials" }, { status: 401 }),
    );
    await assert.rejects(
      checkArachnid(Buffer.from("x"), "image/png"),
      /Arachnid responded 401/,
    );
  });

  test("throws when classification is missing", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({}));
    await assert.rejects(
      checkArachnid(Buffer.from("x"), "image/png"),
      /missing classification/,
    );
  });

  test("throws on a network error", async () => {
    mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(checkArachnid(Buffer.from("x"), "image/png"));
  });
});

describe("quarantine encryption", () => {
  const originalKey = process.env.QUARANTINE_ENCRYPTION_KEY;

  afterEach(() => {
    process.env.QUARANTINE_ENCRYPTION_KEY = originalKey;
  });

  test("decrypts what it encrypted", () => {
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const plaintext = Buffer.from("quarantined test bytes");

    const encrypted = encryptForQuarantine(plaintext);

    assert.notDeepEqual(encrypted.subarray(28), plaintext);
    assert.deepEqual(decryptFromQuarantine(encrypted), plaintext);
  });

  test("uses a fresh IV every time", () => {
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const plaintext = Buffer.from("same input");

    assert.notDeepEqual(
      encryptForQuarantine(plaintext),
      encryptForQuarantine(plaintext),
    );
  });

  test("rejects a tampered object", () => {
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const encrypted = encryptForQuarantine(Buffer.from("quarantined"));
    encrypted[encrypted.length - 1] ^= 0xff;

    assert.throws(() => decryptFromQuarantine(encrypted));
  });

  test("rejects decryption with a different key", () => {
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const encrypted = encryptForQuarantine(Buffer.from("quarantined"));
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(32).toString("base64");

    assert.throws(() => decryptFromQuarantine(encrypted));
  });

  test("refuses a key that isn't 32 bytes", () => {
    process.env.QUARANTINE_ENCRYPTION_KEY = randomBytes(16).toString("base64");
    assert.throws(
      () => encryptForQuarantine(Buffer.from("x")),
      /must be 32 bytes/,
    );
  });
});
