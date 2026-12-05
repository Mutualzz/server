import { db, themesTable, toPublicUser } from "@mutualzz/database";
import type { APITheme } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { deleteCache } from "@mutualzz/cache";
import {
  execNormalizedMany,
  fireAndForget,
  getTheme,
  publicUserColumns,
  requireSpacePermissions,
} from "@mutualzz/util";
import {
  validateThemeLibraryQuery,
  validateThemeRemix,
  validateThemeUpdateQuery,
} from "@mutualzz/validators";
import { and, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { escapeLikePattern } from "../../gateway/memberList/memberNameMatch.ts";
import { cloneTheme } from "../../util/themeSharing.ts";

export default class ThemesController {
  static async library(req: Request, res: Response, next: NextFunction) {
    try {
      const { query, type, style, sort, limit, offset } =
        validateThemeLibraryQuery.parse(req.query);

      const filters: (SQL | undefined)[] = [
        eq(themesTable.visibility, "public"),
        eq(themesTable.status, "active"),
      ];

      if (type) filters.push(eq(themesTable.type, type));
      if (style) filters.push(eq(themesTable.style, style));

      if (query) {
        const pattern = `%${escapeLikePattern(query)}%`;
        filters.push(
          or(
            ilike(themesTable.name, pattern),
            ilike(themesTable.description, pattern),
          ),
        );
      }

      const rows = await execNormalizedMany<APITheme>(
        db.query.themesTable.findMany({
          where: and(...filters),
          orderBy:
            sort === "popular"
              ? [desc(themesTable.useCount), desc(themesTable.id)]
              : [desc(themesTable.publishedAt), desc(themesTable.id)],
          limit: limit + 1,
          offset,
          with: { author: { columns: publicUserColumns } },
        }),
      );

      res.status(HttpStatusCode.Success).json({
        themes: rows.slice(0, limit),
        hasMore: rows.length > limit,
      });
    } catch (error) {
      next(error);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const theme = await getTheme(themeId);

      const isAuthor =
        !!theme?.authorId && BigInt(theme.authorId) === BigInt(req.user.id);
      const isListed =
        theme?.visibility === "public" && theme.status === "active";

      if (!theme || (!isAuthor && !isListed))
        throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

      res.status(HttpStatusCode.Success).json(theme);
    } catch (error) {
      next(error);
    }
  }

  static async remix(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { themeId } = validateThemeUpdateQuery.parse(req.params);
      const { spaceId } = validateThemeRemix.parse(req.body ?? {});

      if (spaceId)
        await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["ManageSpace"],
        });

      const source = await db.query.themesTable.findFirst({
        where: eq(themesTable.id, BigInt(themeId)),
      });

      const isAuthor = !!source && source.authorId === BigInt(user.id);
      const isListed =
        source?.visibility === "public" && source.status === "active";

      if (!source || source.status === "removed" || (!isAuthor && !isListed))
        throw new HttpException(HttpStatusCode.NotFound, "Theme not found");

      const remix = await cloneTheme(source, {
        authorId: BigInt(user.id),
        spaceId: spaceId ? BigInt(spaceId) : null,
        remixedFromId: source.id,
      });

      if (!isAuthor) {
        await db
          .update(themesTable)
          .set({ useCount: sql`${themesTable.useCount} + 1` })
          .where(eq(themesTable.id, source.id));
        fireAndForget(() => deleteCache("theme", themeId));
      }

      res
        .status(HttpStatusCode.Created)
        .json({ ...remix, author: toPublicUser(user) });
    } catch (error) {
      next(error);
    }
  }
}
