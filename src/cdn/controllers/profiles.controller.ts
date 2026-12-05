import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getCache, profileImageCache } from "@mutualzz/cache";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, fetchProfileImageSource, s3Client } from "@mutualzz/util";
import type { NextFunction, Request, Response } from "express";
import path from "path";
import sharp, { type Sharp } from "sharp";
import { MIME_TYPES } from "../Constants";
import { contentEtag, normalizeFormat, playableFrameDelays } from "../utils";
import { AVIF_OPTIONS, limitRender } from "../utils/render";
import {
  profilesGetFontParams,
  profilesGetImageParams,
  profilesGetImageQuery,
  profilesGetMusicParams,
} from "@mutualzz/validators";

const FONT_HASH_RE = /^[a-f0-9]{64}$/i;
const MUSIC_HASH_RE = /^[a-f0-9]{64}$/i;

const FONT_CONTENT_TYPES: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

type ProfileImageKind = "banner" | "background" | "image";

export async function streamObject(
  key: string,
  res: Response,
  contentType: string,
  cacheControl = "public, max-age=31536000, immutable",
) {
  const { Body, ContentLength } = await s3Client.send(
    new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    }),
  );

  if (!Body) {
    throw new HttpException(HttpStatusCode.NotFound, "Asset not found");
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", cacheControl);
  if (ContentLength) {
    res.setHeader("Content-Length", ContentLength.toString());
  }

  const buffer = await Body.transformToByteArray();
  res.status(HttpStatusCode.Success).send(Buffer.from(buffer));
}

async function getProfileImage(
  kind: ProfileImageKind,
  req: Request,
  res: Response,
) {
  const { userId, asset } = profilesGetImageParams.parse(req.params);

  const { format, size, animated } = profilesGetImageQuery.parse(req.query);

  const baseName = path.basename(asset, path.extname(asset));
  const urlExt = path.extname(asset).replace(".", "").toLowerCase();

  const isAnimatedHash = baseName.startsWith("a_");

  let targetFormat = normalizeFormat(format) ?? normalizeFormat(urlExt);

  const explicitAnimated = ["true", "1", "on", "yes"].includes(
    animated?.toString() ?? "",
  );
  const explicitStatic = ["false", "0", "off", "no"].includes(
    animated?.toString() ?? "",
  );

  if (!targetFormat) {
    targetFormat = isAnimatedHash && explicitAnimated ? "webp" : "png";
  }

  let willAnimate: boolean;
  if (targetFormat === "gif") willAnimate = isAnimatedHash && !explicitStatic;
  else if (targetFormat === "webp")
    willAnimate = isAnimatedHash && explicitAnimated;
  else willAnimate = false;

  if (!willAnimate && targetFormat === "gif") targetFormat = "png";

  let cacheKey = `${kind}:${userId}:${baseName}:${targetFormat}`;
  if (size) cacheKey += `:${size}`;
  if (willAnimate) cacheKey += `:a`;

  const cached = await getCache("profileImage", cacheKey);
  if (cached) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("ETag", contentEtag(cached));
    res.setHeader(
      "Content-Type",
      MIME_TYPES[targetFormat] || "application/octet-stream",
    );
    res.status(HttpStatusCode.Success).end(Buffer.from(cached));
    return;
  }

  let sourceBody: Uint8Array;
  try {
    sourceBody = await fetchProfileImageSource(userId, baseName, kind);
  } catch {
    throw new HttpException(HttpStatusCode.NotFound, "Profile image not found");
  }

  let image: Sharp;
  if (willAnimate) image = sharp(sourceBody, { animated: true });
  else image = sharp(sourceBody);

  if (typeof image.toColourspace === "function")
    image = image.toColourspace("srgb");

  if (size)
    image = image.resize(size, size, {
      fit: "inside",
      withoutEnlargement: true,
    });

  let actualFormat: string = targetFormat;

  if (willAnimate) {
    const { delay } = await sharp(sourceBody, { animated: true }).metadata();
    const webpOptions = {
      quality: 80,
      loop: 0,
      delay: playableFrameDelays(delay),
    };
    if (targetFormat === "webp") {
      image = image.webp(webpOptions);
    } else if (targetFormat === "gif") {
      if (!size) {
        const etag = contentEtag(sourceBody);
        profileImageCache.set(cacheKey, sourceBody);
        res.setHeader("Cache-Control", "public, max-age=86400, immutable");
        res.setHeader("ETag", etag);
        res.setHeader("Content-Type", MIME_TYPES["gif"]);
        res.status(HttpStatusCode.Success).end(sourceBody);
        return;
      }

      actualFormat = "webp";
      image = image.webp(webpOptions);
    } else {
      actualFormat = "webp";
      image = image.webp(webpOptions);
    }
  } else {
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
  profileImageCache.set(cacheKey, outputBuffer);

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  res.setHeader("ETag", etag);
  res.setHeader(
    "Content-Type",
    MIME_TYPES[actualFormat] || "application/octet-stream",
  );

  res.status(HttpStatusCode.Success).end(outputBuffer);
}

export default class ProfilesController {
  static async getBanner(req: Request, res: Response, next: NextFunction) {
    try {
      await getProfileImage("banner", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getBackground(req: Request, res: Response, next: NextFunction) {
    try {
      await getProfileImage("background", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getImage(req: Request, res: Response, next: NextFunction) {
    try {
      await getProfileImage("image", req, res);
    } catch (err) {
      next(err);
    }
  }

  static async getFont(req: Request, res: Response, next: NextFunction) {
    try {
      const { userId, font } = profilesGetFontParams.parse(req.params);

      const hash = path.basename(font, path.extname(font));
      const ext = path.extname(font).replace(".", "").toLowerCase();

      if (!FONT_HASH_RE.test(hash)) {
        throw new HttpException(HttpStatusCode.BadRequest, "Invalid font hash");
      }

      const contentType = FONT_CONTENT_TYPES[ext];
      if (!contentType) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid font format",
        );
      }

      await streamObject(
        `profiles/${userId}/fonts/${hash}.${ext}`,
        res,
        contentType,
      );
    } catch (err) {
      next(err);
    }
  }

  static async getMusic(req: Request, res: Response, next: NextFunction) {
    try {
      const { userId, music } = profilesGetMusicParams.parse(req.params);

      const hash = path.basename(music, path.extname(music));
      if (!MUSIC_HASH_RE.test(hash)) {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid music hash",
        );
      }

      await streamObject(
        `profiles/${userId}/music/${hash}.mp3`,
        res,
        "audio/mpeg",
      );
    } catch (err) {
      next(err);
    }
  }
}
