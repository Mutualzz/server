import { cosmeticsTable, db } from "@mutualzz/database";
import type { APICosmetic } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { execNormalizedMany, publicUserColumns } from "@mutualzz/util";
import {
  validateCosmeticBatchQuery,
  validateCosmeticLibraryQuery,
  validateCosmeticParams,
} from "@mutualzz/validators";
import { and, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { escapeLikePattern } from "../../gateway/memberList/memberNameMatch.ts";
import {
  cloneCosmetic,
  countOwnCosmetics,
  loadCosmeticRow,
  MAX_COSMETICS_PER_USER,
  toAPICosmetic,
} from "../../util/cosmetics.ts";

export default class CosmeticsController {
  static async batch(req: Request, res: Response, next: NextFunction) {
    try {
      const { ids } = validateCosmeticBatchQuery.parse(req.query);

      const cosmetics = await execNormalizedMany<APICosmetic>(
        db.query.cosmeticsTable.findMany({
          where: and(
            inArray(cosmeticsTable.id, ids.map(BigInt)),
            eq(cosmeticsTable.status, "active"),
          ),
        }),
      );

      res.status(HttpStatusCode.Success).json({ cosmetics });
    } catch (error) {
      next(error);
    }
  }

  static async library(req: Request, res: Response, next: NextFunction) {
    try {
      const { kind, query, sort, limit, offset } =
        validateCosmeticLibraryQuery.parse(req.query);

      const filters: (SQL | undefined)[] = [
        eq(cosmeticsTable.visibility, "public"),
        eq(cosmeticsTable.status, "active"),
      ];

      if (kind) filters.push(eq(cosmeticsTable.kind, kind));

      if (query) {
        const pattern = `%${escapeLikePattern(query)}%`;
        filters.push(
          or(
            ilike(cosmeticsTable.name, pattern),
            ilike(cosmeticsTable.description, pattern),
          ),
        );
      }

      const rows = await execNormalizedMany<APICosmetic>(
        db.query.cosmeticsTable.findMany({
          where: and(...filters),
          orderBy:
            sort === "popular"
              ? [desc(cosmeticsTable.useCount), desc(cosmeticsTable.id)]
              : [desc(cosmeticsTable.publishedAt), desc(cosmeticsTable.id)],
          limit: limit + 1,
          offset,
          with: { author: { columns: publicUserColumns } },
        }),
      );

      res.status(HttpStatusCode.Success).json({
        cosmetics: rows.slice(0, limit),
        hasMore: rows.length > limit,
      });
    } catch (error) {
      next(error);
    }
  }

  static async remix(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const source = await loadCosmeticRow(cosmeticId);

      const isAuthor = !!source && source.authorId === BigInt(user.id);
      const isListed =
        source?.visibility === "public" && source.status === "active";

      if (!source || source.status === "removed" || (!isAuthor && !isListed))
        throw new HttpException(HttpStatusCode.NotFound, "Cosmetic not found");

      if ((await countOwnCosmetics(user.id)) >= MAX_COSMETICS_PER_USER)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `You can have at most ${MAX_COSMETICS_PER_USER} cosmetics`,
        );

      const remix = await cloneCosmetic(source, BigInt(user.id), source.id);

      if (!isAuthor)
        await db
          .update(cosmeticsTable)
          .set({ useCount: sql`${cosmeticsTable.useCount} + 1` })
          .where(eq(cosmeticsTable.id, source.id));

      res.status(HttpStatusCode.Created).json(toAPICosmetic(remix));
    } catch (error) {
      next(error);
    }
  }
}
