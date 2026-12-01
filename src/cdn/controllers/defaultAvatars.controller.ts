import { GetObjectCommand } from "@aws-sdk/client-s3";
import { defaultAvatarCache, getCache } from "@mutualzz/cache";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, s3Client } from "@mutualzz/util";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import path from "path";
import sharp, { type FormatEnum } from "sharp";
import { MIME_TYPES } from "../Constants";
import {
  defaultAvatarsGetParams,
  defaultAvatarsGetQuery,
} from "@mutualzz/validators";
import { limitRender, resizeSquare } from "../utils/render";

export default class DefaultAvatarsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = defaultAvatarsGetParams.parse(req.params);

      if (!id.match(/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid default avatar ID",
        );

      const { format, size, version } = defaultAvatarsGetQuery.parse(req.query);

      const ext = path.extname(id).replace(".", "").toLowerCase();
      const finalFormat = format || ext;
      const name = id.replace(/\.[^/.]+$/, "");

      let cacheKey = `${name}:${finalFormat}:${version}`;
      if (size) cacheKey += `:${size}`;

      let outputBuffer = await getCache("defaultAvatar", cacheKey);

      if (!outputBuffer) {
        // Fetch original from S3
        const { Body } = await s3Client.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: `defaultAvatars/${version}/${id}`,
          }),
        );

        if (!Body) {
          throw new HttpException(
            HttpStatusCode.NotFound,
            "Default Avatar not found",
          );
        }

        const originalBuffer = await Body.transformToByteArray();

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

        defaultAvatarCache.set(cacheKey, outputBuffer);
      }

      // Compute ETag from transformed buffer
      const etag = crypto.createHash("md5").update(outputBuffer).digest("hex");

      if (req.headers["if-none-match"] === etag) {
        res.status(304).end();
        return;
      }

      // Set headers
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("ETag", etag);
      res.setHeader(
        "Content-Type",
        MIME_TYPES[finalFormat] || "application/octet-stream",
      );

      // Common once
      res.status(HttpStatusCode.Success).end(outputBuffer);
    } catch (err) {
      next(err);
    }
  }
}
