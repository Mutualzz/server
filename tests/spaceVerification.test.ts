import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyVerificationBits,
  getRulesScreeningBlock,
  getVerificationBlock,
  isVerificationExempt,
  memberFlags,
  permissionFlags,
  TIMEOUT_KEPT_BITS,
} from "@mutualzz/bitfield";
import {
  NotificationLevel,
  resolveEffectiveNotificationLevel,
} from "@mutualzz/types";

const now = Date.UTC(2026, 11, 22, 12, 0, 0);
const minutesAgo = (minutes: number) => new Date(now - minutes * 60 * 1000);

describe("verification block", () => {
  test("level 0 never blocks", () => {
    assert.equal(
      getVerificationBlock({
        level: 0,
        emailVerified: false,
        accountCreatedAt: minutesAgo(0),
        joinedAt: minutesAgo(0),
        now,
      }),
      null,
    );
  });

  test("each level includes the ones below it", () => {
    assert.deepEqual(
      getVerificationBlock({
        level: 3,
        emailVerified: false,
        accountCreatedAt: minutesAgo(60),
        joinedAt: minutesAgo(60),
        now,
      }),
      { reason: "email", endsAt: null },
    );
    assert.deepEqual(
      getVerificationBlock({
        level: 3,
        emailVerified: true,
        accountCreatedAt: minutesAgo(2),
        joinedAt: minutesAgo(60),
        now,
      }),
      { reason: "accountAge", endsAt: now + 3 * 60 * 1000 },
    );
    assert.deepEqual(
      getVerificationBlock({
        level: 3,
        emailVerified: true,
        accountCreatedAt: minutesAgo(60),
        joinedAt: minutesAgo(4),
        now,
      }),
      { reason: "memberAge", endsAt: now + 6 * 60 * 1000 },
    );
    assert.equal(
      getVerificationBlock({
        level: 2,
        emailVerified: true,
        accountCreatedAt: minutesAgo(60),
        joinedAt: minutesAgo(0),
        now,
      }),
      null,
    );
  });

  test("roles, Manage Space and Administrator are exempt", () => {
    assert.equal(isVerificationExempt(0n, 1), true);
    assert.equal(isVerificationExempt(permissionFlags.ManageSpace, 0), true);
    assert.equal(isVerificationExempt(permissionFlags.Administrator, 0), true);
    assert.equal(isVerificationExempt(permissionFlags.SendMessages, 0), false);
  });

  test("a block keeps only reading", () => {
    const bits =
      permissionFlags.ViewChannel |
      permissionFlags.ReadMessageHistory |
      permissionFlags.SendMessages;
    assert.equal(
      applyVerificationBits(bits, { reason: "email", endsAt: null }),
      bits & TIMEOUT_KEPT_BITS,
    );
    assert.equal(applyVerificationBits(bits, null), bits);
  });
});

describe("default notification level", () => {
  test("a member setting wins over the space default", () => {
    assert.equal(
      resolveEffectiveNotificationLevel({
        spaceLevel: NotificationLevel.Mentions,
        spaceDefaultLevel: NotificationLevel.All,
      }),
      NotificationLevel.Mentions,
    );
  });

  test("members without a setting follow the space default", () => {
    assert.equal(
      resolveEffectiveNotificationLevel({
        spaceLevel: null,
        spaceDefaultLevel: NotificationLevel.All,
      }),
      NotificationLevel.All,
    );
    assert.equal(
      resolveEffectiveNotificationLevel({ spaceLevel: null }),
      NotificationLevel.Mentions,
    );
  });
});

describe("rules screening block", () => {
  const sendBits = permissionFlags.ViewChannel | permissionFlags.SendMessages;

  test("blocks a pending member while screening is on", () => {
    assert.deepEqual(
      getRulesScreeningBlock({
        screeningEnabled: true,
        memberFlags: memberFlags.PendingRules,
        bits: sendBits,
      }),
      { reason: "rules", endsAt: null },
    );
  });

  test("does nothing when screening is off or the member accepted", () => {
    assert.equal(
      getRulesScreeningBlock({
        screeningEnabled: false,
        memberFlags: memberFlags.PendingRules,
        bits: sendBits,
      }),
      null,
    );
    assert.equal(
      getRulesScreeningBlock({
        screeningEnabled: true,
        memberFlags: memberFlags.OnboardingCompleted,
        bits: sendBits,
      }),
      null,
    );
  });

  test("Manage Space and Administrator skip it", () => {
    for (const bit of [
      permissionFlags.ManageSpace,
      permissionFlags.Administrator,
    ])
      assert.equal(
        getRulesScreeningBlock({
          screeningEnabled: true,
          memberFlags: memberFlags.PendingRules,
          bits: sendBits | bit,
        }),
        null,
      );
  });
});
