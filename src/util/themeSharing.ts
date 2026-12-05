import { CopyObjectCommand } from "@aws-sdk/client-s3";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  db,
  savedThemesTable,
  spacesTable,
  themesTable,
  userSettingsTable,
} from "@mutualzz/database";
import type { APITheme, APIUserSettings } from "@mutualzz/types";
import { normalizeUserSettings } from "@mutualzz/types";
import {
  bucketName,
  emitEvent,
  execNormalized,
  getSpace,
  getTheme,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import { Logger } from "@mutualzz/logger";
import { and, eq, inArray, ne } from "drizzle-orm";
import {
  themeBackgroundS3Key,
  themeBackgroundVideoS3Key,
} from "./themeBackground.ts";

const logger = new Logger({ tag: "ThemeSharing" });

type ThemeRow = typeof themesTable.$inferSelect;

const toPlainJson = <Value>(value: Value): Value =>
  value == null ? value : JSON.parse(JSON.stringify(value));

const copyObject = (fromKey: string, toKey: string) =>
  s3Client.send(
    new CopyObjectCommand({
      Bucket: bucketName,
      CopySource: `${bucketName}/${fromKey}`,
      Key: toKey,
    }),
  );

const copyThemeBackground = async (
  fromThemeId: string,
  toThemeId: string,
  hash: string,
) => {
  await copyObject(
    themeBackgroundS3Key(fromThemeId, hash),
    themeBackgroundS3Key(toThemeId, hash),
  );

  if (hash.startsWith("a_"))
    await copyObject(
      themeBackgroundVideoS3Key(fromThemeId, hash),
      themeBackgroundVideoS3Key(toThemeId, hash),
    ).catch(() => undefined);
};

export const cloneTheme = async (
  source: ThemeRow,
  target: {
    authorId: bigint;
    spaceId: bigint | null;
    remixedFromId: bigint | null;
  },
) => {
  const id = BigInt(Snowflake.generate());

  let backgroundImage: string | null = null;
  if (source.backgroundImage) {
    try {
      await copyThemeBackground(
        source.id.toString(),
        id.toString(),
        source.backgroundImage,
      );
      backgroundImage = source.backgroundImage;
    } catch (error) {
      logger.error(
        `Failed to copy the background of theme ${source.id}`,
        error,
      );
    }
  }

  const clone = await execNormalized<APITheme | null>(
    db
      .insert(themesTable)
      .values({
        id,
        name: source.name,
        description: source.description,
        type: source.type,
        style: source.style,
        adaptive: source.adaptive,
        colors: toPlainJson(source.colors),
        typography: toPlainJson(source.typography),
        wallpaper: toPlainJson(source.wallpaper),
        backgroundImage,
        authorId: target.authorId,
        spaceId: target.spaceId,
        remixedFromId: target.remixedFromId,
      })
      .returning()
      .then((rows) => rows[0] ?? null),
  );

  if (!clone) throw new Error(`Failed to clone theme ${source.id}`);

  return clone;
};

const refreshSpace = async (spaceId: string) => {
  await deleteCache("space", spaceId);
  await invalidateCache("spaceHydrated", spaceId);

  const space = await getSpace(spaceId);
  if (!space) return;

  await emitEvent({ event: "SpaceUpdate", space_id: spaceId, data: space });
};

export const notifyThemeChanged = async (
  themeId: string,
  options: { includeOwnSpace?: boolean } = {},
) => {
  const theme = await getTheme(themeId);
  if (!theme) return;

  const [spaces, users] = await Promise.all([
    db
      .select({ id: spacesTable.id })
      .from(spacesTable)
      .where(
        and(
          eq(spacesTable.themeId, themeId),
          theme.spaceId && !options.includeOwnSpace
            ? ne(spacesTable.id, BigInt(theme.spaceId))
            : undefined,
        ),
      ),
    db
      .select({ userId: userSettingsTable.userId })
      .from(userSettingsTable)
      .where(eq(userSettingsTable.currentTheme, themeId)),
  ]);

  await Promise.all([
    ...spaces.map((space) => refreshSpace(space.id.toString())),
    ...users.map((user) =>
      emitEvent({
        event: "ThemeUpdate",
        user_id: user.userId.toString(),
        data: theme,
      }),
    ),
  ]);
};

const switchUserTheme = async (
  userId: bigint,
  fromThemeId: string,
  toThemeId: string,
) => {
  const settings = await execNormalized<APIUserSettings | null>(
    db
      .update(userSettingsTable)
      .set({ currentTheme: toThemeId })
      .where(
        and(
          eq(userSettingsTable.userId, userId),
          eq(userSettingsTable.currentTheme, fromThemeId),
        ),
      )
      .returning()
      .then((rows) => rows[0] ?? null),
  );

  if (!settings) return;

  const normalized = normalizeUserSettings(settings);
  await setCache("userSettings", userId.toString(), normalized);
  await emitEvent({
    event: "UserSettingsUpdate",
    user_id: userId.toString(),
    data: normalized,
  });
};

export const handOverTheme = async (
  theme: ThemeRow,
  options: { departingUserId?: bigint } = {},
) => {
  const themeId = theme.id.toString();

  const [savers, currentUsers, spaces] = await Promise.all([
    db
      .select({ userId: savedThemesTable.userId })
      .from(savedThemesTable)
      .where(eq(savedThemesTable.themeId, theme.id)),
    db
      .select({ userId: userSettingsTable.userId })
      .from(userSettingsTable)
      .where(eq(userSettingsTable.currentTheme, themeId)),
    db
      .select({ id: spacesTable.id, ownerId: spacesTable.ownerId })
      .from(spacesTable)
      .where(eq(spacesTable.themeId, themeId)),
  ]);

  const userIds = new Set(
    [...savers, ...currentUsers]
      .map((row) => row.userId)
      .filter((userId) => userId !== theme.authorId),
  );

  for (const userId of userIds) {
    try {
      const copy = await cloneTheme(theme, {
        authorId: userId,
        spaceId: null,
        remixedFromId: null,
      });

      await emitEvent({
        event: "ThemeUpdate",
        user_id: userId.toString(),
        data: copy,
      });
      await switchUserTheme(userId, themeId, copy.id);
    } catch (error) {
      logger.error(`Failed to hand theme ${themeId} to user ${userId}`, error);
    }
  }

  const spacesToKeep = spaces.filter((space) => {
    if (options.departingUserId && space.ownerId === options.departingUserId)
      return false;
    if (space.id === theme.spaceId) return !!options.departingUserId;
    return true;
  });

  for (const space of spacesToKeep) {
    try {
      const copy = await cloneTheme(theme, {
        authorId: space.ownerId,
        spaceId: space.id,
        remixedFromId: null,
      });

      await db
        .update(spacesTable)
        .set({ themeId: copy.id })
        .where(eq(spacesTable.id, space.id));
      await refreshSpace(space.id.toString());
    } catch (error) {
      logger.error(
        `Failed to hand theme ${themeId} to space ${space.id}`,
        error,
      );
    }
  }
};

export const handOverAuthoredThemes = async (authorId: bigint) => {
  const themes = await db.query.themesTable.findMany({
    where: and(
      eq(themesTable.authorId, authorId),
      ne(themesTable.status, "removed"),
    ),
  });

  for (const theme of themes)
    await handOverTheme(theme, { departingUserId: authorId });
};

export const handOverSpaceThemes = async (
  spaceIds: bigint[],
  options: { skipAuthorId?: bigint } = {},
) => {
  if (spaceIds.length === 0) return;

  const themes = await db.query.themesTable.findMany({
    where: and(
      inArray(themesTable.spaceId, spaceIds),
      ne(themesTable.status, "removed"),
      options.skipAuthorId
        ? ne(themesTable.authorId, options.skipAuthorId)
        : undefined,
    ),
  });

  for (const theme of themes) {
    try {
      await handOverTheme(theme);
    } catch (error) {
      logger.error(`Failed to hand over space theme ${theme.id}`, error);
    }
  }
};
