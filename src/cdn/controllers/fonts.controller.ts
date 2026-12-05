import { db, fontsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { validateCdnFontParam } from "@mutualzz/validators";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { streamObject } from "./profiles.controller";

const FONT_CONTENT_TYPES: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

const FONT_CACHE_CONTROL = "public, max-age=3600";

export default class FontsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateCdnFontParam.parse(req.params);

      const font = await db.query.fontsTable.findFirst({
        columns: { storageKey: true, ext: true },
        where: and(
          eq(fontsTable.id, BigInt(fontId)),
          eq(fontsTable.status, "active"),
        ),
      });

      const contentType = font && FONT_CONTENT_TYPES[font.ext];
      if (!font || !contentType) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      await streamObject(font.storageKey, res, contentType, FONT_CACHE_CONTROL);
    } catch (error) {
      next(error);
    }
  }
}
