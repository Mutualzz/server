import type { APIProfileMobileLayoutEntry } from "@mutualzz/types";

export const filterMobileLayoutForBlocks = (
  layout: readonly APIProfileMobileLayoutEntry[],
  visibleBlocks: readonly { id: string }[],
): APIProfileMobileLayoutEntry[] => {
  const visibleIds = new Set(visibleBlocks.map((block) => block.id));
  return layout.filter((entry) => visibleIds.has(entry.id));
};

export { normalizeMobileLayout } from "@mutualzz/types";
