import type { APIEquippedCosmetics, CosmeticKind } from "@mutualzz/types";

export const applyEquipChanges = (
  current: APIEquippedCosmetics | null | undefined,
  changes: Partial<Record<CosmeticKind, string | null | undefined>>,
  options: { space: boolean },
): APIEquippedCosmetics | null => {
  const next: APIEquippedCosmetics = { ...(current ?? {}) };

  for (const [kind, value] of Object.entries(changes) as [
    CosmeticKind,
    string | null | undefined,
  ][]) {
    if (value === undefined) continue;

    if (value === "main" || (value === null && !options.space))
      delete next[kind];
    else next[kind] = value;
  }

  return Object.keys(next).length ? next : null;
};
