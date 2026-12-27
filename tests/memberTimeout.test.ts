import {
  applyTimeoutBits,
  isTimedOut,
  permissionFlags,
} from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const {
  Administrator,
  ReadMessageHistory,
  SendMessages,
  ViewChannel,
  Connect,
} = permissionFlags;

const NOW = Date.UTC(2026, 11, 20, 12);
const LATER = new Date(NOW + 60_000).toISOString();
const EARLIER = new Date(NOW - 60_000).toISOString();

describe("member timeouts", () => {
  test("only a future end counts as timed out", () => {
    assert.equal(isTimedOut(LATER, NOW), true);
    assert.equal(isTimedOut(EARLIER, NOW), false);
    assert.equal(isTimedOut(null, NOW), false);
    assert.equal(isTimedOut("not a date", NOW), false);
  });

  test("a timed out member keeps only view and read history", () => {
    const bits = ViewChannel | ReadMessageHistory | SendMessages | Connect;
    assert.equal(
      applyTimeoutBits(bits, LATER, NOW),
      ViewChannel | ReadMessageHistory,
    );
  });

  test("a timeout never adds bits the member did not have", () => {
    assert.equal(applyTimeoutBits(SendMessages, LATER, NOW), 0n);
  });

  test("administrators and ended timeouts keep every bit", () => {
    const adminBits = Administrator | SendMessages;
    assert.equal(applyTimeoutBits(adminBits, LATER, NOW), adminBits);
    assert.equal(applyTimeoutBits(SendMessages, EARLIER, NOW), SendMessages);
  });
});
