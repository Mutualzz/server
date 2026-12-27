import {
  desktopFootprintSize,
  desktopReadingOrder,
  nearestSupportedMobileSize,
  normalizeMobileLayout,
  placeBlocksAtDesktopBottom,
  PROFILE_MOBILE_EXCLUDED_BLOCK_TYPES,
  type APIMobileProfileBlock,
  type APIProfileBlock,
  type APIProfileMobileLayoutEntry,
  type ProfileBlockSize,
} from "@mutualzz/types";

const LAYOUT_KEYS = new Set([
  "id",
  "x",
  "y",
  "width",
  "height",
  "zIndex",
  "locked",
  "hidden",
  "groupId",
  "rotation",
  "hiddenOnDesktop",
  "size",
  "order",
]);

const sortedContent = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedContent);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entryValue]) => entryValue != null)
        .sort(([firstKey], [secondKey]) => firstKey.localeCompare(secondKey))
        .map(([key, entryValue]) => [key, sortedContent(entryValue)]),
    );
  }
  return value;
};

export const blockContentKey = (
  block: APIProfileBlock | APIMobileProfileBlock,
) => {
  const content = Object.fromEntries(
    Object.entries(block).filter(([key]) => !LAYOUT_KEYS.has(key)),
  );
  return JSON.stringify(sortedContent(content));
};

export interface MobileWidgetMergeResult {
  blocks: APIProfileBlock[];
  mobileLayout: APIProfileMobileLayoutEntry[];
  linked: number;
  addedHiddenOnDesktop: number;
  hiddenOnMobile: number;
}

const isMobileShown = (type: APIProfileBlock["type"]) =>
  !PROFILE_MOBILE_EXCLUDED_BLOCK_TYPES.includes(type);

export const mergeMobileWidgets = (
  blocks: readonly APIProfileBlock[],
  mobileBlocks: readonly APIMobileProfileBlock[],
): MobileWidgetMergeResult => {
  const widgets = mobileBlocks
    .filter((widget) => isMobileShown(widget.type))
    .sort((first, second) => first.order - second.order);

  const unmatchedBlocks = blocks.filter((block) => isMobileShown(block.type));
  const takenIds = new Set(blocks.map((block) => block.id));
  const layout: APIProfileMobileLayoutEntry[] = [];
  const newWidgets: { widget: APIMobileProfileBlock; id: string }[] = [];
  let linked = 0;

  for (const widget of widgets) {
    const widgetKey = blockContentKey(widget);
    const matchIndex = unmatchedBlocks.findIndex(
      (block) =>
        block.type === widget.type && blockContentKey(block) === widgetKey,
    );
    const size = nearestSupportedMobileSize(widget.type, widget.size);

    if (matchIndex >= 0) {
      const [match] = unmatchedBlocks.splice(matchIndex, 1);
      layout.push({ id: match.id, size, order: layout.length });
      linked++;
      continue;
    }

    let id = widget.id;
    for (let suffix = 1; takenIds.has(id); suffix++)
      id = `${widget.id}-${suffix}`;
    takenIds.add(id);
    newWidgets.push({ widget, id });
    layout.push({ id, size, order: layout.length });
  }

  const placements = placeBlocksAtDesktopBottom(
    blocks,
    newWidgets.map(({ widget }) =>
      nearestSupportedMobileSize(widget.type, widget.size),
    ) as ProfileBlockSize[],
  );

  const addedBlocks = newWidgets.map(({ widget, id }, index) => {
    const { size: _size, order: _order, ...content } = widget;
    return {
      ...content,
      ...placements[index],
      id,
      hiddenOnDesktop: true,
    } as APIProfileBlock;
  });

  const hiddenBlocks = desktopReadingOrder(unmatchedBlocks);
  for (const block of hiddenBlocks) {
    layout.push({
      id: block.id,
      size: nearestSupportedMobileSize(block.type, desktopFootprintSize(block)),
      order: layout.length,
      hidden: true,
    });
  }

  const mergedBlocks = [...blocks, ...addedBlocks];

  return {
    blocks: mergedBlocks,
    mobileLayout: normalizeMobileLayout(mergedBlocks, layout),
    linked,
    addedHiddenOnDesktop: addedBlocks.length,
    hiddenOnMobile: hiddenBlocks.length,
  };
};
