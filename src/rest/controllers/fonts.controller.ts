import { db, fontsTable, toPublicUser } from "@mutualzz/database";
import type { APIPrivateUser } from "@mutualzz/types";
import { HttpStatusCode } from "@mutualzz/types";
import { normalizeJSON } from "@mutualzz/util";
import { validateFontLibraryQuery } from "@mutualzz/validators";
import { and, desc, eq, ilike, or, type SQL } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { escapeLikePattern } from "../../gateway/memberList/memberNameMatch.ts";
import { toAPIFont } from "../../util/fontRows.ts";

export default class FontsController {
  static async library(req: Request, res: Response, next: NextFunction) {
    try {
      const { query, sort, limit, offset } = validateFontLibraryQuery.parse(
        req.query,
      );

      const filters: (SQL | undefined)[] = [
        eq(fontsTable.visibility, "public"),
        eq(fontsTable.status, "active"),
      ];

      if (query) {
        const pattern = `%${escapeLikePattern(query)}%`;
        filters.push(
          or(
            ilike(fontsTable.displayName, pattern),
            ilike(fontsTable.familyName, pattern),
          ),
        );
      }

      const rows = await db.query.fontsTable.findMany({
        where: and(...filters),
        orderBy:
          sort === "popular"
            ? [desc(fontsTable.useCount), desc(fontsTable.id)]
            : [desc(fontsTable.publishedAt), desc(fontsTable.id)],
        limit: limit + 1,
        offset,
        with: { owner: true },
      });

      const page = rows.slice(0, limit);

      res.status(HttpStatusCode.Success).json({
        fonts: page.map(({ owner, ...font }) => ({
          ...toAPIFont(font),
          owner: toPublicUser(
            normalizeJSON(owner) as unknown as APIPrivateUser,
          ),
        })),
        hasMore: rows.length > limit,
      });
    } catch (error) {
      next(error);
    }
  }
}
