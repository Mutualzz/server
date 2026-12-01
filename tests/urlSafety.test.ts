import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { afterEach, describe, mock, test } from "node:test";
import { isSafeFetchUrl, isSafeFetchUrlAsync } from "../src/util/urlSafety.ts";

const resolveTo = (...addresses: string[]) =>
  mock.method(dns, "lookup", async () =>
    addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    })),
  );

afterEach(() => mock.restoreAll());

describe("addresses in the link", () => {
  for (const url of [
    "https://example.com/",
    "http://93.184.215.14/",
    "https://fcbarcelona.com/",
    "https://fdic.gov/",
    "https://fe80.example.com/",
  ])
    test(`allows ${url}`, () => assert.equal(isSafeFetchUrl(url), true));

  for (const url of [
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://10.1.2.3/",
    "http://100.64.0.1/",
    "http://169.254.169.254/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fd00::1]/",
    "http://[fe90::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://localhost/",
    "http://localhost./",
    "http://api.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/",
    "http://user:password@example.com/",
    "ftp://example.com/",
    "file:///etc/passwd",
    "not a link",
  ])
    test(`refuses ${url}`, () => assert.equal(isSafeFetchUrl(url), false));
});

describe("addresses behind a domain", () => {
  for (const address of [
    "93.184.215.14",
    "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
  ])
    test(`allows ${address}`, async () => {
      resolveTo(address);
      assert.equal(await isSafeFetchUrlAsync("https://example.com/"), true);
    });

  for (const address of [
    "127.0.0.1",
    "100.96.1.1",
    "::1",
    "::",
    "fe90::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
  ])
    test(`refuses ${address}`, async () => {
      resolveTo(address);
      assert.equal(await isSafeFetchUrlAsync("https://example.com/"), false);
    });

  test("refuses a domain when one of its addresses is private", async () => {
    resolveTo("93.184.215.14", "10.0.0.1");
    assert.equal(await isSafeFetchUrlAsync("https://example.com/"), false);
  });

  test("refuses a domain that does not resolve", async () => {
    mock.method(dns, "lookup", async () => {
      throw new Error("ENOTFOUND");
    });
    assert.equal(await isSafeFetchUrlAsync("https://example.com/"), false);
  });
});
