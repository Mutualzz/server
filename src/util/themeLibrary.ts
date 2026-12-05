import { deleteCache } from "@mutualzz/cache";
import { db, fontsTable, themesTable } from "@mutualzz/database";
import type { APITheme } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { execNormalized, normalizeJSON } from "@mutualzz/util";
import { isCustomFontRef, parseCustomFontIdRef } from "@mutualzz/validators";
import { and, count, eq, inArray, isNull, ne } from "drizzle-orm";
import { collectFontIds } from "./fontRefAccess.ts";

export const MAX_PUBLISHED_THEMES_PER_USER = 50;
export const MAX_PUBLISHED_THEMES_PER_SPACE = 25;

type ThemeRow = typeof themesTable.$inferSelect;

export const assertThemeFontsShareable = async (theme: {
  typography?: { fontFamily?: string | null } | null;
}) => {
  const fontFamily = theme.typography?.fontFamily?.trim();
  if (
    fontFamily &&
    isCustomFontRef(fontFamily) &&
    !parseCustomFontIdRef(fontFamily)
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Pick this theme's custom font again before publishing it",
    );

  const fontIds = collectFontIds(theme);
  if (!fontIds.length) return;

  const shareable = await db
    .select({ id: fontsTable.id })
    .from(fontsTable)
    .where(
      and(
        inArray(fontsTable.id, fontIds.map(BigInt)),
        eq(fontsTable.status, "active"),
        eq(fontsTable.visibility, "public"),
      ),
    );

  if (shareable.length < fontIds.length)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Publish this theme's custom font to the community first",
    );
};

const countPublishedThemes = async (theme: ThemeRow) => {
  const [{ total }] = await db
    .select({ total: count() })
    .from(themesTable)
    .where(
      and(
        eq(themesTable.visibility, "public"),
        ne(themesTable.id, theme.id),
        theme.spaceId
          ? eq(themesTable.spaceId, theme.spaceId)
          : and(
              eq(themesTable.authorId, theme.authorId),
              isNull(themesTable.spaceId),
            ),
      ),
    );

  return total;
};

const updateVisibility = async (
  theme: ThemeRow,
  visibility: "private" | "public",
) => {
  const updated = await execNormalized<APITheme | null>(
    db
      .update(themesTable)
      .set({
        visibility,
        ...(visibility === "public" ? { publishedAt: new Date() } : {}),
      })
      .where(eq(themesTable.id, theme.id))
      .returning()
      .then((rows) => rows[0] ?? null),
  );

  if (!updated)
    throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

  await deleteCache("theme", theme.id.toString());
  return updated;
};

export const loadThemeRow = async (
  themeId: string,
  scope: { spaceId: string } | { authorId: string },
) => {
  const theme = await db.query.themesTable.findFirst({
    where: and(
      eq(themesTable.id, BigInt(themeId)),
      "spaceId" in scope
        ? eq(themesTable.spaceId, BigInt(scope.spaceId))
        : and(
            eq(themesTable.authorId, BigInt(scope.authorId)),
            isNull(themesTable.spaceId),
          ),
    ),
  });

  if (!theme)
    throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

  return theme;
};

export const publishTheme = async (theme: ThemeRow) => {
  if (theme.status === "removed")
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "This theme was removed and can't be published",
    );

  if (theme.visibility === "public")
    return normalizeJSON(theme) as unknown as APITheme;

  await assertThemeFontsShareable(theme);

  const limit = theme.spaceId
    ? MAX_PUBLISHED_THEMES_PER_SPACE
    : MAX_PUBLISHED_THEMES_PER_USER;

  if ((await countPublishedThemes(theme)) >= limit)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      theme.spaceId
        ? `A space can publish up to ${limit} themes`
        : `You can publish up to ${limit} themes`,
    );

  return updateVisibility(theme, "public");
};

export const unpublishTheme = (theme: ThemeRow) =>
  updateVisibility(theme, "private");
