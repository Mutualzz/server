import { db, fontsTable, savedFontsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { parseCustomFontIdRef } from "@mutualzz/validators";
import { and, eq, inArray, or } from "drizzle-orm";

interface FontRefSource {
  pageFontFamily?: string | null;
  displayNameStyle?: { font?: string | null } | null;
  blocks?: unknown[] | null;
  typography?: { fontFamily?: string | null } | null;
}

export const collectFontIds = (source: FontRefSource | null | undefined) => {
  if (!source) return [];

  const candidates = [
    source.pageFontFamily,
    source.displayNameStyle?.font,
    source.typography?.fontFamily,
    ...(source.blocks ?? []).map(
      (block) =>
        (block as { appearance?: { font?: string | null } | null }).appearance
          ?.font,
    ),
  ];

  const fontIds = candidates
    .map(parseCustomFontIdRef)
    .filter((fontId): fontId is string => !!fontId);

  return [...new Set(fontIds)];
};

export const assertFontIdsUsable = async (
  userId: string,
  nextFontIds: string[],
  previousFontIds: string[] = [],
) => {
  const addedFontIds = nextFontIds.filter(
    (fontId) => !previousFontIds.includes(fontId),
  );
  if (!addedFontIds.length) return;

  const userKey = BigInt(userId);

  const usable = await db
    .selectDistinct({ id: fontsTable.id })
    .from(fontsTable)
    .leftJoin(
      savedFontsTable,
      and(
        eq(savedFontsTable.fontId, fontsTable.id),
        eq(savedFontsTable.userId, userKey),
      ),
    )
    .where(
      and(
        inArray(fontsTable.id, addedFontIds.map(BigInt)),
        eq(fontsTable.status, "active"),
        or(
          eq(fontsTable.ownerId, userKey),
          eq(fontsTable.visibility, "public"),
          eq(savedFontsTable.userId, userKey),
        ),
      ),
    );

  if (usable.length < addedFontIds.length) {
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "You can only use your own fonts, fonts you saved or public fonts",
    );
  }
};
