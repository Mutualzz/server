import { SPACE_INSIGHTS_RETENTION_DAYS } from "@mutualzz/types";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_VOICE_SESSION_MS = 1000;
export const SPACE_INSIGHTS_RETENTION_MS =
  SPACE_INSIGHTS_RETENTION_DAYS * DAY_MS;

export interface VoiceSessionState {
  spaceId?: unknown;
  channelId?: unknown;
  joinedAt?: number | null;
}

export const utcDay = (time: Date | number = Date.now()) =>
  new Date(time).toISOString().slice(0, 10);

export const voiceSessionWindow = (
  session: VoiceSessionState,
  endedAt: number,
) => {
  if (session.spaceId == null || session.channelId == null) return null;
  const startedAt = Number(session.joinedAt ?? 0);
  if (!startedAt || endedAt - startedAt < MIN_VOICE_SESSION_MS) return null;
  return {
    startedAt: Math.max(startedAt, endedAt - SPACE_INSIGHTS_RETENTION_MS),
    endedAt,
  };
};

export const endsVoiceSession = (
  previous: VoiceSessionState,
  next: VoiceSessionState,
) =>
  previous.channelId != null &&
  (String(previous.channelId) !== String(next.channelId ?? "") ||
    String(previous.spaceId ?? "") !== String(next.spaceId ?? "") ||
    Number(previous.joinedAt ?? 0) !== Number(next.joinedAt ?? 0));
