import { deleteCache, setCache } from "@mutualzz/cache";
import {
  db,
  savedThemesTable,
  themesTable,
  toPublicUser,
} from "@mutualzz/database";
import type { APITheme } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  convertGifToMp4,
  deleteThemeBackgroundImage,
  execNormalized,
  fireAndForget,
  getTheme,
  normalizeJSON,
  publicUserColumns,
  Snowflake,
  uploadThemeBackgroundImage,
} from "@mutualzz/util";
import {
  imageFileValidator,
  validateThemeCreate,
  validateThemeUpdateBody,
  validateThemeUpdateQuery,
} from "@mutualzz/validators";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  assertFontIdsUsable,
  collectFontIds,
} from "../../../util/fontRefAccess.ts";
import {
  assertThemeFontsShareable,
  loadThemeRow,
  publishTheme,
  unpublishTheme,
} from "../../../util/themeLibrary.ts";
import {
  handOverTheme,
  notifyThemeChanged,
} from "../../../util/themeSharing.ts";

async function loadPersonalTheme(themeId: string, userId: string) {
  let theme = await getTheme(themeId);
  if (!theme)
    theme = await execNormalized<APITheme | null>(
      db.query.themesTable.findFirst({
        where: and(
          eq(themesTable.id, BigInt(themeId)),
          isNull(themesTable.spaceId),
        ),
      }),
    );

  if (!theme || theme.spaceId)
    throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

  if (theme.authorId && BigInt(theme.authorId) !== BigInt(userId))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not allowed to update this theme",
    );

  return theme;
}

export default class MeThemesController {
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const validatedTheme = validateThemeCreate.parse(req.body);

      await assertFontIdsUsable(user.id, collectFontIds(validatedTheme));

      const insertedTheme = await execNormalized<APITheme | null>(
        db
          .insert(themesTable)
          .values({
            id: BigInt(Snowflake.generate()),
            ...validatedTheme,
            authorId: BigInt(user.id),
            spaceId: null,
          })
          .returning()
          .then((rows) => (rows.length ? rows[0] : null)),
      );

      if (!insertedTheme)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create theme",
        );

      const newTheme = {
        ...insertedTheme,
        author: toPublicUser(user),
      };

      res.status(HttpStatusCode.Created).json(newTheme);

      fireAndForget(() => setCache("theme", newTheme.id, newTheme));
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadPersonalTheme(themeId, user.id);
      const validatedTheme = validateThemeUpdateBody.parse(req.body);

      await assertFontIdsUsable(
        user.id,
        collectFontIds(validatedTheme),
        collectFontIds(theme),
      );

      if (theme.visibility === "public" && validatedTheme.typography)
        await assertThemeFontsShareable(validatedTheme);

      const updates: Record<string, unknown> = {
        ...validatedTheme,
        updatedAt: new Date(),
      };

      if (validatedTheme.backgroundImage === null && theme.backgroundImage) {
        await deleteThemeBackgroundImage(themeId, theme.backgroundImage);
        updates.backgroundImage = null;
      }

      let updatedTheme = await execNormalized<APITheme | null>(
        db
          .update(themesTable)
          .set(updates)
          .where(eq(themesTable.id, BigInt(theme.id)))
          .returning()
          .then((rows) => (rows.length ? rows[0] : null)),
      );

      if (!updatedTheme)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update theme",
        );

      updatedTheme = {
        ...updatedTheme,
        author: theme.author || user,
      };

      res.status(HttpStatusCode.Success).json(updatedTheme);

      fireAndForget(
        async () => {
          await setCache("theme", themeId, updatedTheme);
          await notifyThemeChanged(themeId);
        },
        {
          label: "cache:set:theme",
          meta: { themeId },
        },
      );
    } catch (error) {
      next(error);
    }
  }

  static async previewBackground(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      if (!req.file)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Background image is required",
        );

      const imageFile = imageFileValidator.parse(req.file);
      if (imageFile.mimetype !== "image/gif")
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only animated GIFs have a video preview",
        );

      const video = await convertGifToMp4(imageFile.buffer);
      if (!video)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Could not convert the GIF",
        );

      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "no-store");
      res.status(HttpStatusCode.Success).end(video);
    } catch (error) {
      next(error);
    }
  }

  static async putBackground(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadPersonalTheme(themeId, user.id);

      if (!req.file)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Background image is required",
        );

      imageFileValidator.parse(req.file);
      const backgroundImage = await uploadThemeBackgroundImage(
        themeId,
        req.file,
        theme.backgroundImage,
      );

      let updatedTheme = await execNormalized<APITheme | null>(
        db
          .update(themesTable)
          .set({ backgroundImage, updatedAt: new Date() })
          .where(eq(themesTable.id, BigInt(themeId)))
          .returning()
          .then((rows) => (rows.length ? rows[0] : null)),
      );

      if (!updatedTheme)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update theme",
        );

      updatedTheme = {
        ...updatedTheme,
        author: theme.author || user,
      };

      res.status(HttpStatusCode.Success).json(updatedTheme);
      fireAndForget(async () => {
        await setCache("theme", themeId, updatedTheme);
        await notifyThemeChanged(themeId);
      });
    } catch (error) {
      next(error);
    }
  }

  static async deleteBackground(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadPersonalTheme(themeId, user.id);

      if (theme.backgroundImage) {
        await deleteThemeBackgroundImage(themeId, theme.backgroundImage);
      }

      let updatedTheme = await execNormalized<APITheme | null>(
        db
          .update(themesTable)
          .set({ backgroundImage: null, updatedAt: new Date() })
          .where(eq(themesTable.id, BigInt(themeId)))
          .returning()
          .then((rows) => (rows.length ? rows[0] : null)),
      );

      if (!updatedTheme)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update theme",
        );

      updatedTheme = {
        ...updatedTheme,
        author: theme.author || user,
      };

      res.status(HttpStatusCode.Success).json(updatedTheme);
      fireAndForget(async () => {
        await setCache("theme", themeId, updatedTheme);
        await notifyThemeChanged(themeId);
      });
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadPersonalTheme(themeId, user.id);

      if (!theme.authorId)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Woah there! You can't delete an official theme",
        );

      await handOverTheme(await loadThemeRow(themeId, { authorId: user.id }));

      if (theme.backgroundImage) {
        await deleteThemeBackgroundImage(themeId, theme.backgroundImage);
      }

      await db.delete(themesTable).where(eq(themesTable.id, BigInt(themeId)));

      res.status(HttpStatusCode.Success).send({
        id: theme.id,
      });

      fireAndForget(() => deleteCache("theme", themeId), {
        label: "cache:delete:theme",
        meta: { themeId },
      });
    } catch (error) {
      next(error);
    }
  }

  static async publish(req: Request, res: Response, next: NextFunction) {
    try {
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadThemeRow(themeId, { authorId: req.user.id });

      res.status(HttpStatusCode.Success).json(await publishTheme(theme));
    } catch (error) {
      next(error);
    }
  }

  static async unpublish(req: Request, res: Response, next: NextFunction) {
    try {
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await loadThemeRow(themeId, { authorId: req.user.id });

      res.status(HttpStatusCode.Success).json(await unpublishTheme(theme));
    } catch (error) {
      next(error);
    }
  }

  static async saved(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await db.query.savedThemesTable.findMany({
        where: eq(savedThemesTable.userId, BigInt(req.user.id)),
        orderBy: [desc(savedThemesTable.createdAt)],
        with: {
          theme: { with: { author: { columns: publicUserColumns } } },
        },
      });

      const themes = normalizeJSON(
        rows
          .map((row) => row.theme)
          .filter((theme) => theme.status === "active"),
      ) as unknown as APITheme[];

      res.status(HttpStatusCode.Success).json(themes);
    } catch (error) {
      next(error);
    }
  }

  static async save(req: Request, res: Response, next: NextFunction) {
    try {
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const userId = BigInt(req.user.id);

      const theme = await db.query.themesTable.findFirst({
        where: and(
          eq(themesTable.id, BigInt(themeId)),
          eq(themesTable.visibility, "public"),
          eq(themesTable.status, "active"),
        ),
      });

      if (!theme)
        throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

      if (theme.authorId === userId && !theme.spaceId)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "You can't save your own theme",
        );

      await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(savedThemesTable)
          .values({ userId, themeId: theme.id })
          .onConflictDoNothing()
          .returning({ themeId: savedThemesTable.themeId });

        if (inserted.length)
          await tx
            .update(themesTable)
            .set({ useCount: sql`${themesTable.useCount} + 1` })
            .where(eq(themesTable.id, theme.id));
      });

      fireAndForget(() => deleteCache("theme", themeId));
      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async unsave(req: Request, res: Response, next: NextFunction) {
    try {
      const { themeId } = validateThemeUpdateQuery.parse(req.params);

      await db.transaction(async (tx) => {
        const removed = await tx
          .delete(savedThemesTable)
          .where(
            and(
              eq(savedThemesTable.userId, BigInt(req.user.id)),
              eq(savedThemesTable.themeId, BigInt(themeId)),
            ),
          )
          .returning({ themeId: savedThemesTable.themeId });

        if (removed.length)
          await tx
            .update(themesTable)
            .set({
              useCount: sql`greatest(${themesTable.useCount} - 1, 0)`,
            })
            .where(eq(themesTable.id, BigInt(themeId)));
      });

      fireAndForget(() => deleteCache("theme", themeId));
      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }
}
