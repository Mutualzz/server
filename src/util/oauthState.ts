import { HttpException, HttpStatusCode } from "@mutualzz/types";
import crypto from "crypto";

const APP_STATE_PREFIX = "app-";

const hashVerifier = (verifier: string) =>
  crypto.createHash("sha256").update(verifier).digest("hex");

export function createOAuthState(isApp: boolean) {
  const verifier = crypto.randomBytes(32).toString("hex");
  const nonce = crypto.randomBytes(24).toString("hex");

  return {
    state: isApp ? `${APP_STATE_PREFIX}${nonce}` : nonce,
    verifier,
    verifierHash: hashVerifier(verifier),
  };
}

export function matchesVerifier(
  expectedHash: string | undefined,
  verifier: string | undefined,
) {
  if (!expectedHash || !verifier) return false;

  const expected = Buffer.from(expectedHash);
  const actual = Buffer.from(hashVerifier(verifier));
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

export const outdatedClientError = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    "Update Mutualzz to link this account",
  );
