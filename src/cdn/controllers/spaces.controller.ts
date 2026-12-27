import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getCache, spaceIconCache } from "@mutualzz/cache";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, s3Client } from "@mutualzz/util";
import type { NextFunction, Request, Response } from "express";
import path from "path";
import sharp, { type Sharp } from "sharp";
import { MIME_TYPES } from "../Constants";
import { contentEtag, normalizeFormat, playableFrameDelays } from "../utils";
import { AVIF_OPTIONS, limitRender, resizeSquare } from "../utils/render";
import {
  spacesGetIconQuery,
  spacesGetIconParams,
  spacesGetImageParams,
} from "@mutualzz/validators";
import {
  spaceImageKey,
  type SpaceImageKind,
} from "@mutualzz/util/spaceImages.ts";

const WIDE_STATIC_FORMATS = new Set(["png", "webp", "avif", "jpg"]);

async function sendWideSpaceImage(
  kind: Exclude<SpaceImageKind, "icon">,
  req: Request,
  res: Response,
) {
  const { spaceId, asset } = spacesGetImageParams.parse(req.params);
  const { format, size, animated } = spacesGetIconQuery.parse(req.query);

  const baseName = path.basename(asset, path.extname(asset));
  const urlExt = path.extname(asset).replace(".", "").toLowerCase();
  const isAnimatedHash = baseName.startsWith("a_");
  const requestedFormat = normalizeFormat(format) ?? normalizeFormat(urlExt);

  const explicitStatic = ["false", "0", "off", "no"].includes(
    animated?.toString() ?? "",
  );
  const willAnimate = isAnimatedHash && !explicitStatic;

  let targetFormat: string;
  if (willAnimate) targetFormat = requestedFormat === "gif" ? "gif" : "webp";
  else
    targetFormat =
      requestedFormat && WIDE_STATIC_FORMATS.has(requestedFormat)
        ? requestedFormat
        : "png";

  let cacheKey = `${kind}:${spaceId}:${baseName}:${targetFormat}`;
  if (size) cacheKey += `:${size}`;

  const sendBuffer = (buffer: Uint8Array) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("ETag", contentEtag(buffer));
    res.setHeader(
      "Content-Type",
      MIME_TYPES[targetFormat] || "application/octet-stream",
    );
    res.status(HttpStatusCode.Success).end(Buffer.from(buffer));
  };

  const cached = await getCache("spaceIcon", cacheKey);
  if (cached) {
    sendBuffer(cached);
    return;
  }

  let sourceBody: Uint8Array;
  try {
    const { Body } = await s3Client.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: spaceImageKey(kind, spaceId, baseName),
      }),
    );
    if (!Body) throw new Error("Empty body");
    sourceBody = await Body.transformToByteArray();
  } catch {
    throw new HttpException(HttpStatusCode.NotFound, "Image not found");
  }

  let image: Sharp = sharp(sourceBody, { animated: willAnimate });
  if (typeof image.toColourspace === "function")
    image = image.toColourspace("srgb");

  if (size)
    image = image.resize(size, size, {
      fit: "inside",
      withoutEnlargement: true,
    });

  if (willAnimate) {
    const { delay } = await sharp(sourceBody, {
      animated: true,
    }).metadata();
    const frameDelays = playableFrameDelays(delay);
    image =
      targetFormat === "gif"
        ? image.gif({ loop: 0, delay: frameDelays })
        : image.webp({ quality: 80, loop: 0, delay: frameDelays });
  } else if (targetFormat === "webp") image = image.webp({ quality: 80 });
  else if (targetFormat === "avif") image = image.avif(AVIF_OPTIONS);
  else if (targetFormat === "jpg")
    image = image.jpeg({ mozjpeg: true, quality: 82 });
  else image = image.png({ compressionLevel: 9 });

  const outputBuffer = await limitRender(
    req,
    { source: sourceBody, size },
    () => image.toBuffer(),
  );

  spaceIconCache.set(cacheKey, outputBuffer);
  sendBuffer(outputBuffer);
}

export default class SpacesController {
  static async getBanner(req: Request, res: Response, next: NextFunction) {
    try {
      await sendWideSpaceImage("banner", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getInviteBackground(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      await sendWideSpaceImage("inviteBackground", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getGuideBanner(req: Request, res: Response, next: NextFunction) {
    try {
      await sendWideSpaceImage("guideBanner", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getGuideResource(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      await sendWideSpaceImage("guideResource", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getEventCover(req: Request, res: Response, next: NextFunction) {
    try {
      await sendWideSpaceImage("eventCover", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getIcon(req: Request, res: Response, next: NextFunction) {
    try {
      const { spaceId, icon } = spacesGetIconParams.parse(req.params);

      const { format, size, animated } = spacesGetIconQuery.parse(req.query);

      const baseName = path.basename(icon, path.extname(icon));
      const urlExt = path.extname(icon).replace(".", "").toLowerCase();

      const isAnimatedHash = baseName.startsWith("a_");

      // Normalize caller intent: choose target format from ?format override or URL ext
      let targetFormat = normalizeFormat(format) ?? normalizeFormat(urlExt);

      const explicitAnimated = ["true", "1", "on", "yes"].includes(
        animated?.toString() ?? "",
      );
      const explicitStatic = ["false", "0", "off", "no"].includes(
        animated?.toString() ?? "",
      );

      if (!targetFormat)
        targetFormat = isAnimatedHash && explicitAnimated ? "webp" : "png";

      let willAnimate: boolean;
      if (targetFormat === "gif")
        willAnimate = isAnimatedHash && !explicitStatic;
      else if (targetFormat === "webp")
        willAnimate = isAnimatedHash && explicitAnimated;
      else willAnimate = false;

      if (!willAnimate && targetFormat === "gif") targetFormat = "png";

      let cacheKey = `${spaceId}:${baseName}:${targetFormat}`;
      if (size) cacheKey += `:${size}`;
      if (willAnimate) cacheKey += `:a`;

      const cached = await getCache("spaceIcon", cacheKey);
      if (cached) {
        res.setHeader("Cache-Control", "public, max-age=86400, immutable");
        res.setHeader("ETag", contentEtag(cached));
        res.setHeader(
          "Content-Type",
          MIME_TYPES[targetFormat] || "application/octet-stream",
        );
        res.status(HttpStatusCode.Success).end(Buffer.from(cached));
        return;
      }

      const sourceExt = isAnimatedHash ? "gif" : "png";
      const sourceKey = `icons/spaces/${spaceId}/${baseName}.${sourceExt}`;

      let sourceBody: Uint8Array;
      try {
        const { Body } = await s3Client.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: sourceKey,
          }),
        );
        if (!Body) throw new Error("Empty body");
        sourceBody = await Body.transformToByteArray();
      } catch {
        throw new HttpException(HttpStatusCode.NotFound, "Icon not found");
      }

      let image: Sharp;
      if (willAnimate) image = sharp(sourceBody, { animated: true });
      else image = sharp(sourceBody);

      if (typeof image.toColourspace === "function")
        image = image.toColourspace("srgb");

      if (size) image = await resizeSquare(image, sourceBody, size);

      let actualFormat: string = targetFormat;

      if (willAnimate) {
        // Animated branch
        if (targetFormat === "webp") {
          image = image.webp({ quality: 80, loop: 0 });
        } else if (targetFormat === "gif") {
          if (!size) {
            const etag = contentEtag(sourceBody);
            spaceIconCache.set(cacheKey, sourceBody);
            res.setHeader("Cache-Control", "public, max-age=86400, immutable");
            res.setHeader("ETag", etag);
            res.setHeader("Content-Type", MIME_TYPES["gif"]);
            res.status(HttpStatusCode.Success).end(sourceBody);
            return;
          } else {
            actualFormat = "webp";
            image = image.webp({ quality: 80, loop: 0 });
          }
        } else {
          actualFormat = "webp";
          image = image.webp({ quality: 80, loop: 0 });
        }
      } else {
        // Static branch
        switch (targetFormat) {
          case "png":
            image = image.png({ compressionLevel: 9 });
            break;
          case "webp":
            image = image.webp({ quality: 80 });
            break;
          case "avif":
            image = image.avif(AVIF_OPTIONS);
            break;
          case "jpg":
            image = image.jpeg({ mozjpeg: true, quality: 82 });
            break;
          case "gif":
            // This shouldn't happen due to prior logic, but just in case
            actualFormat = "png";
            image = image.png({ compressionLevel: 9 });
            break;
          default:
            actualFormat = "png";
            image = image.png({ compressionLevel: 9 });
        }
      }

      const outputBuffer = await limitRender(
        req,
        { source: sourceBody, size },
        () => image.toBuffer(),
      );

      const etag = contentEtag(outputBuffer);
      spaceIconCache.set(cacheKey, outputBuffer);

      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      res.setHeader("ETag", etag);
      res.setHeader(
        "Content-Type",
        MIME_TYPES[actualFormat] || "application/octet-stream",
      );

      res.status(HttpStatusCode.Success).end(outputBuffer);
    } catch (err) {
      next(err);
    }
  }
}
