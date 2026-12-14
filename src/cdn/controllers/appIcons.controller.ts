import { GetObjectCommand } from "@aws-sdk/client-s3";
import { SERVER_ROOT } from "@mutualzz/util/serverRoot";
import { appIconCache, getCache } from "@mutualzz/cache";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, s3Client } from "@mutualzz/util";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import { readFile } from "fs/promises";
import path from "path";
import sharp, { type FormatEnum } from "sharp";
import { MIME_TYPES } from "../Constants";
import { appIconsGetParams, appIconsGetQuery } from "@mutualzz/validators";
import {
  findApplicationIconHash,
  renderApplicationIcon,
  sendIcon,
} from "./applications.controller";
import { limitRender, resizeSquare } from "../utils/render";

const LOCAL_ASSETS_DIR = path.join(SERVER_ROOT, "assets", "app-icons");

async function readLocalIcon(id: string) {
  try {
    return await readFile(path.join(LOCAL_ASSETS_DIR, `${id}.png`));
  } catch {
    return null;
  }
}

async function readS3Icon(id: string) {
  try {
    const { Body } = await s3Client.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: `app-icons/${id}.png`,
      }),
    );
    if (!Body) return null;
    return Buffer.from(await Body.transformToByteArray());
  } catch {
    return null;
  }
}

export default class AppIconsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = appIconsGetParams.parse(req.params);

      const { format, size } = appIconsGetQuery.parse(req.query);

      const applicationIcon = await findApplicationIconHash(id);
      if (applicationIcon !== undefined) {
        if (!applicationIcon)
          throw new HttpException(
            HttpStatusCode.NotFound,
            "App icon not found",
          );

        const result = await renderApplicationIcon(
          req,
          id,
          applicationIcon,
          format,
          size,
        );
        sendIcon(res, result.buffer, result.format, "public, max-age=3600");
        return;
      }

      let cacheKey = `${id}:${format}`;
      if (size) cacheKey += `:${size}`;

      let outputBuffer = await getCache("appIcon", cacheKey);

      if (!outputBuffer) {
        const originalBuffer =
          (await readS3Icon(id)) ?? (await readLocalIcon(id));

        if (!originalBuffer) {
          throw new HttpException(
            HttpStatusCode.NotFound,
            "App icon not found",
          );
        }

        if (!size && !format) {
          outputBuffer = originalBuffer;
        } else {
          let image = sharp(originalBuffer);

          if (format) {
            image = image.toFormat(format as keyof FormatEnum);
          }

          if (size && !isNaN(Number(size))) {
            const numericSize = Number(size);
            image = await resizeSquare(image, originalBuffer, numericSize);
          }

          outputBuffer = await limitRender(
            req,
            { source: originalBuffer, size },
            () => image.toBuffer(),
          );
        }

        appIconCache.set(cacheKey, outputBuffer);
      }

      const etag = crypto.createHash("md5").update(outputBuffer).digest("hex");

      if (req.headers["if-none-match"] === etag) {
        res.status(304).end();
        return;
      }

      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("ETag", etag);
      res.setHeader(
        "Content-Type",
        MIME_TYPES[format] || "application/octet-stream",
      );

      res.status(HttpStatusCode.Success).end(outputBuffer);
    } catch (err) {
      next(err);
    }
  }
}
