const MAX_DURATION_GAP_SEC = 6;

export interface LyricsCandidate {
  trackName?: string | null;
  artistName?: string | null;
  duration?: number | null;
  syncedLyrics?: string | null;
}

const normalizeName = (name: string | null | undefined) => {
  const lowered = (name ?? "").normalize("NFKC").trim().toLowerCase();
  return lowered.replace(/[^\p{L}\p{M}\p{N}]/gu, "") || lowered;
};

export function pickSyncedLyrics(
  candidates: LyricsCandidate[],
  trackName: string,
  artistName: string,
  durationSec: number,
): string | null {
  const wantedTrack = normalizeName(trackName);
  const wantedArtist = normalizeName(artistName);
  let closest: string | null = null;
  let closestGap = MAX_DURATION_GAP_SEC;

  for (const candidate of candidates) {
    if (!candidate.syncedLyrics || !candidate.duration) continue;
    if (normalizeName(candidate.trackName) !== wantedTrack) continue;
    if (normalizeName(candidate.artistName) !== wantedArtist) continue;

    const gap = Math.abs(candidate.duration - durationSec);
    if (gap > closestGap || (closest !== null && gap === closestGap)) continue;
    closest = candidate.syncedLyrics;
    closestGap = gap;
  }
  return closest;
}
