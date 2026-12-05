import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { db, fontsTable, savedFontsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  bucketName,
  fireAndForgetAll,
  generateHash,
  markProfileAssetPending,
  profileFontKey,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import {
  fontExtFromFile,
  fontFileValidator,
  validateFontParam,
  validateFontPublish,
  validateFontRename,
} from "@mutualzz/validators";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { readFontFileInfo } from "../../../util/fontInfo.ts";
import { toAPIFont } from "../../../util/fontRows.ts";
import { dropFontFromThemes } from "../../../util/themeFontRemoval.ts";

const MAX_FONTS_PER_USER = 25;
const DISPLAY_NAME_LIMIT = 100;

const FONT_CONTENT_TYPES = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
} as const;

const storeFontFile = async (
  key: string,
  buffer: Uint8Array,
  ext: keyof typeof FONT_CONTENT_TYPES,
) => {
  try {
    await s3Client.send(
      new HeadObjectCommand({ Bucket: bucketName, Key: key }),
    );
  } catch {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: buffer,
        ContentType: FONT_CONTENT_TYPES[ext],
      }),
    );
  }
};

const ownFontWhere = (fontId: string, userId: string) =>
  and(
    eq(fontsTable.id, BigInt(fontId)),
    eq(fontsTable.ownerId, BigInt(userId)),
  );

export default class MeFontsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const ownerId = BigInt(req.user.id);

      const [ownFonts, savedRows] = await Promise.all([
        db.query.fontsTable.findMany({
          where: eq(fontsTable.ownerId, ownerId),
          orderBy: desc(fontsTable.createdAt),
        }),
        db
          .select({ font: fontsTable })
          .from(savedFontsTable)
          .innerJoin(fontsTable, eq(savedFontsTable.fontId, fontsTable.id))
          .where(
            and(
              eq(savedFontsTable.userId, ownerId),
              eq(fontsTable.status, "active"),
            ),
          )
          .orderBy(desc(savedFontsTable.createdAt)),
      ]);

      res.status(HttpStatusCode.Success).json({
        fonts: ownFonts.map(toAPIFont),
        saved: savedRows.map((row) => toAPIFont(row.font)),
      });
    } catch (error) {
      next(error);
    }
  }

  static async upload(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      if (!req.file) {
        throw new HttpException(HttpStatusCode.BadRequest, "No file uploaded");
      }

      const file = fontFileValidator.parse(req.file);
      const ext = fontExtFromFile(file);
      const hash = generateHash(file.buffer, false);
      const ownerId = BigInt(user.id);

      const existing = await db.query.fontsTable.findFirst({
        where: and(
          eq(fontsTable.ownerId, ownerId),
          eq(fontsTable.hash, hash),
          eq(fontsTable.ext, ext),
        ),
      });

      if (existing) {
        res.status(HttpStatusCode.Success).json(toAPIFont(existing));
        return;
      }

      const [{ total }] = await db
        .select({ total: count() })
        .from(fontsTable)
        .where(eq(fontsTable.ownerId, ownerId));

      if (total >= MAX_FONTS_PER_USER) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `You can upload up to ${MAX_FONTS_PER_USER} fonts`,
        );
      }

      const info = readFontFileInfo(file.buffer);
      if (!info) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This file is not a valid font",
        );
      }

      const storageKey = profileFontKey(user.id, hash, ext);
      await storeFontFile(storageKey, file.buffer, ext);

      const fileName = file.originalname
        .replace(/\.(woff2|woff|ttf|otf)$/i, "")
        .trim();
      const displayName = (info.familyName ?? fileName ?? "")
        .slice(0, DISPLAY_NAME_LIMIT)
        .trim();

      const [font] = await db
        .insert(fontsTable)
        .values({
          id: BigInt(Snowflake.generate()),
          ownerId,
          hash,
          ext,
          storageKey,
          displayName: displayName || "Custom font",
          familyName: info.familyName,
          restricted: info.restricted,
          licenseKind: info.licenseKind,
          licenseUrl: info.licenseUrl,
          licenseText: info.licenseText,
        })
        .returning();

      res.status(HttpStatusCode.Created).json(toAPIFont(font));
    } catch (error) {
      next(error);
    }
  }

  static async rename(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateFontParam.parse(req.params);
      const { displayName } = validateFontRename.parse(req.body);

      const [font] = await db
        .update(fontsTable)
        .set({ displayName })
        .where(
          and(
            eq(fontsTable.id, BigInt(fontId)),
            eq(fontsTable.ownerId, BigInt(req.user.id)),
          ),
        )
        .returning();

      if (!font) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      res.status(HttpStatusCode.Success).json(toAPIFont(font));
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { fontId } = validateFontParam.parse(req.params);

      const [font] = await db
        .delete(fontsTable)
        .where(
          and(
            eq(fontsTable.id, BigInt(fontId)),
            eq(fontsTable.ownerId, BigInt(user.id)),
          ),
        )
        .returning();

      if (!font) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      await markProfileAssetPending(
        user.id,
        "font",
        `${font.hash}.${font.ext}`,
      );

      fireAndForgetAll([
        {
          label: "font:delete:themes",
          run: () =>
            dropFontFromThemes({
              fontId: font.id,
              fontName: font.displayName,
              ownerId: font.ownerId,
              includeOwnerThemes: true,
              notifyOwner: false,
            }),
        },
      ]);

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async publish(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateFontParam.parse(req.params);
      const { licenseKind, confirmRights } = validateFontPublish.parse(
        req.body,
      );

      const font = await db.query.fontsTable.findFirst({
        where: ownFontWhere(fontId, req.user.id),
      });

      if (!font) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      if (font.status === "removed") {
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This font was removed and can't be published",
        );
      }

      if (font.restricted) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This font's license doesn't allow sharing it",
        );
      }

      const canDeclare = font.licenseKind === "unknown" || font.licenseDeclared;
      const declaring = canDeclare && !!licenseKind && confirmRights === true;

      if (font.licenseKind === "unknown" && !declaring) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Pick the font's license and confirm you have the right to share it",
        );
      }

      const [updated] = await db
        .update(fontsTable)
        .set({
          visibility: "public",
          publishedAt: new Date(),
          ...(declaring ? { licenseKind, licenseDeclared: true } : {}),
        })
        .where(eq(fontsTable.id, font.id))
        .returning();

      res.status(HttpStatusCode.Success).json(toAPIFont(updated));
    } catch (error) {
      next(error);
    }
  }

  static async unpublish(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateFontParam.parse(req.params);

      const [font] = await db
        .update(fontsTable)
        .set({ visibility: "private" })
        .where(ownFontWhere(fontId, req.user.id))
        .returning();

      if (!font) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      fireAndForgetAll([
        {
          label: "font:unpublish:themes",
          run: () =>
            dropFontFromThemes({
              fontId: font.id,
              fontName: font.displayName,
              ownerId: font.ownerId,
              includeOwnerThemes: false,
              notifyOwner: false,
            }),
        },
      ]);

      res.status(HttpStatusCode.Success).json(toAPIFont(font));
    } catch (error) {
      next(error);
    }
  }

  static async save(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateFontParam.parse(req.params);
      const userId = BigInt(req.user.id);

      const font = await db.query.fontsTable.findFirst({
        where: and(
          eq(fontsTable.id, BigInt(fontId)),
          eq(fontsTable.visibility, "public"),
          eq(fontsTable.status, "active"),
        ),
      });

      if (!font) {
        throw new HttpException(HttpStatusCode.NotFound, "Font not found");
      }

      if (font.ownerId === userId) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "You can't save your own font",
        );
      }

      await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(savedFontsTable)
          .values({ userId, fontId: font.id })
          .onConflictDoNothing()
          .returning({ fontId: savedFontsTable.fontId });

        if (inserted.length) {
          await tx
            .update(fontsTable)
            .set({ useCount: sql`${fontsTable.useCount} + 1` })
            .where(eq(fontsTable.id, font.id));
        }
      });

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async unsave(req: Request, res: Response, next: NextFunction) {
    try {
      const { fontId } = validateFontParam.parse(req.params);
      const fontKey = BigInt(fontId);

      await db.transaction(async (tx) => {
        const removed = await tx
          .delete(savedFontsTable)
          .where(
            and(
              eq(savedFontsTable.userId, BigInt(req.user.id)),
              eq(savedFontsTable.fontId, fontKey),
            ),
          )
          .returning({ fontId: savedFontsTable.fontId });

        if (removed.length) {
          await tx
            .update(fontsTable)
            .set({ useCount: sql`greatest(${fontsTable.useCount} - 1, 0)` })
            .where(eq(fontsTable.id, fontKey));
        }
      });

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }
}
