import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { getClientIp } from "../src/util/ClientIp.ts";

const VISITOR = "203.0.113.7";
const CLOUDFLARE = "173.245.48.5";
const TRAEFIK = "10.0.1.4";

const clientIp = (
  remoteAddress: string | undefined,
  headers: Record<string, string> = {},
) =>
  getClientIp({
    socket: { remoteAddress },
    headers,
  } as unknown as IncomingMessage);

test("a direct visitor can't fake their address", () => {
  assert.equal(
    clientIp(VISITOR, {
      "x-forwarded-for": "1.2.3.4",
      "cf-connecting-ip": "1.2.3.4",
    }),
    VISITOR,
  );
});

test("a visitor through Cloudflare is recognised", () => {
  assert.equal(
    clientIp(TRAEFIK, {
      "x-forwarded-for": CLOUDFLARE,
      "cf-connecting-ip": VISITOR,
    }),
    VISITOR,
  );
});

test("the Cloudflare header is ignored when the request skipped Cloudflare", () => {
  assert.equal(
    clientIp(TRAEFIK, {
      "x-forwarded-for": VISITOR,
      "cf-connecting-ip": "1.2.3.4",
    }),
    VISITOR,
  );
});

test("a forged first hop is ignored", () => {
  assert.equal(
    clientIp(TRAEFIK, { "x-forwarded-for": `1.2.3.4, ${VISITOR}` }),
    VISITOR,
  );
});

test("IPv4 addresses written as IPv6 are normalised", () => {
  assert.equal(clientIp(`::ffff:${VISITOR}`), VISITOR);
});

test("a missing address stays undefined", () => {
  assert.equal(clientIp(undefined), undefined);
});
