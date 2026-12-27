import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  endsVoiceSession,
  SPACE_INSIGHTS_RETENTION_MS,
  utcDay,
  voiceSessionWindow,
} from "../src/util/spaceInsightsTime.ts";

const START = Date.UTC(2026, 11, 26, 10, 0, 0);
const voiceState = (overrides: Record<string, unknown> = {}) => ({
  spaceId: "1000",
  channelId: "2000",
  joinedAt: START,
  ...overrides,
});

describe("space insights time helpers", () => {
  test("days are UTC dates", () => {
    assert.equal(utcDay(Date.UTC(2026, 11, 26, 23, 59, 59)), "2026-12-26");
    assert.equal(utcDay(Date.UTC(2026, 11, 27, 0, 0, 0)), "2026-12-27");
  });

  test("voice sessions need a space, a channel and at least a second", () => {
    assert.deepEqual(voiceSessionWindow(voiceState(), START + 60_000), {
      startedAt: START,
      endedAt: START + 60_000,
    });
    assert.equal(voiceSessionWindow(voiceState(), START + 500), null);
    assert.equal(
      voiceSessionWindow(voiceState({ spaceId: null }), START + 60_000),
      null,
    );
    assert.equal(
      voiceSessionWindow(voiceState({ joinedAt: null }), START + 60_000),
      null,
    );
  });

  test("very long sessions are cut to the kept history", () => {
    const endedAt = START + SPACE_INSIGHTS_RETENTION_MS * 2;
    assert.equal(
      voiceSessionWindow(voiceState(), endedAt)?.startedAt,
      endedAt - SPACE_INSIGHTS_RETENTION_MS,
    );
  });

  test("a session ends on a move, a new join or a different space", () => {
    const previous = voiceState();
    assert.equal(endsVoiceSession(previous, voiceState()), false);
    assert.equal(
      endsVoiceSession(previous, voiceState({ channelId: "2001" })),
      true,
    );
    assert.equal(
      endsVoiceSession(previous, voiceState({ joinedAt: START + 1 })),
      true,
    );
    assert.equal(
      endsVoiceSession(previous, voiceState({ spaceId: "1001" })),
      true,
    );
    assert.equal(
      endsVoiceSession(voiceState({ channelId: null }), voiceState()),
      false,
    );
  });
});
