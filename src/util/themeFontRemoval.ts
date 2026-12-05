import { deleteCache } from "@mutualzz/cache";
import {
  db,
  savedThemesTable,
  spacesTable,
  themesTable,
  userSettingsTable,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { eq, inArray, ne, sql, and } from "drizzle-orm";
import { createNotification } from "./notifications.ts";
import { notifyThemeChanged } from "./themeSharing.ts";

const logger = new Logger({ tag: "ThemeFontRemoval" });

const DEFAULT_THEME_FONT_FAMILY = "Rubik";

interface FontRemoval {
  fontId: bigint;
  fontName: string;
  ownerId: bigint;
  includeOwnerThemes: boolean;
  notifyOwner: boolean;
}

const themeRecipients = async (theme: {
  id: bigint;
  authorId: bigint | null;
}) => {
  const themeId = theme.id.toString();
  const [savers, currentUsers, spaceOwners] = await Promise.all([
    db
      .select({ userId: savedThemesTable.userId })
      .from(savedThemesTable)
      .where(eq(savedThemesTable.themeId, theme.id)),
    db
      .select({ userId: userSettingsTable.userId })
      .from(userSettingsTable)
      .where(eq(userSettingsTable.currentTheme, themeId)),
    db
      .select({ userId: spacesTable.ownerId })
      .from(spacesTable)
      .where(eq(spacesTable.themeId, themeId)),
  ]);

  const userIds = new Set<bigint>();
  if (theme.authorId) userIds.add(theme.authorId);
  for (const row of [...savers, ...currentUsers, ...spaceOwners])
    userIds.add(row.userId);
  return userIds;
};

export const dropFontFromThemes = async ({
  fontId,
  fontName,
  ownerId,
  includeOwnerThemes,
  notifyOwner,
}: FontRemoval) => {
  const fontRef = `font:${fontId}`;
  const themes = await db
    .select({
      id: themesTable.id,
      name: themesTable.name,
      authorId: themesTable.authorId,
      typography: themesTable.typography,
    })
    .from(themesTable)
    .where(
      and(
        sql`${themesTable.typography}->>'fontFamily' = ${fontRef}`,
        includeOwnerThemes ? undefined : ne(themesTable.authorId, ownerId),
      ),
    );

  if (themes.length === 0) return;

  await db
    .update(themesTable)
    .set({
      typography: sql`jsonb_set(${themesTable.typography}, '{fontFamily}', ${JSON.stringify(DEFAULT_THEME_FONT_FAMILY)}::jsonb)`,
    })
    .where(
      inArray(
        themesTable.id,
        themes.map((theme) => theme.id),
      ),
    );

  for (const theme of themes) {
    const themeId = theme.id.toString();
    try {
      await deleteCache("theme", themeId);
      await notifyThemeChanged(themeId, { includeOwnSpace: true });

      const recipients = await themeRecipients(theme);
      if (!notifyOwner) recipients.delete(ownerId);

      await Promise.all(
        [...recipients].map((userId) =>
          createNotification({
            userId: userId.toString(),
            type: "theme_font_removed",
            data: { themeId, themeName: theme.name, fontName },
          }),
        ),
      );
    } catch (error) {
      logger.error(
        `Failed to drop font ${fontId} from theme ${themeId}`,
        error,
      );
    }
  }
};
