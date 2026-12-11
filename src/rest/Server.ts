import "./instrument";

import * as Sentry from "@sentry/node";
import bodyParser from "body-parser";
import cors from "cors";
import express, { Router } from "express";
import fg from "fast-glob";
import helmet from "helmet";
import { createServer } from "http";
import multer from "multer";
import { mkdirSync, openAsBlob } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "path";
import { pathToFileURL } from "url";
import SentryController from "./controllers/sentry.controller";
import { logger } from "./Logger";
import authMiddleware from "./middlewares/auth.middleware";
import errorMiddleware from "./middlewares/error.middleware";
import requireAuthMiddleware from "./middlewares/requireAuth.middleware";
import { DEFAULT_PORT, MAX_FILE_SIZE_BYTES } from "./util";
import type { LogLevel } from "@mutualzz/logger";
import {
  checkArachnid,
  detectMediaType,
  fontMimeTypeForFilename,
  isFontBuffer,
  reportToNCMEC,
  validateAttachment,
} from "@mutualzz/util/contentSafety";
import { createLimiter, getClientIp } from "@mutualzz/util";
import { closeHttpServer } from "@mutualzz/util/closeHttpServer";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";

declare global {
  interface BigInt {
    toJSON(): string;
  }
}

BigInt.prototype.toJSON = function () {
  return String(this);
};

const UPLOAD_FOLDER = path.join(tmpdir(), "mutualzz-uploads");
const FILE_HEAD_BYTES = 64;

const uploadFileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  const fontMimeType = fontMimeTypeForFilename(file.originalname);
  if (fontMimeType) file.mimetype = fontMimeType;

  const { ok, reason } = validateAttachment(file.mimetype, file.size);
  if (!ok)
    return cb(
      new HttpException(HttpStatusCode.BadRequest, reason ?? "Invalid file"),
    );

  cb(null, true);
};

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: uploadFileFilter,
});

mkdirSync(UPLOAD_FOLDER, { recursive: true });

export const attachmentUpload = multer({
  storage: multer.diskStorage({ destination: UPLOAD_FOLDER }),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: uploadFileFilter,
});

const readFileHead = async (file: Express.Multer.File) => {
  if (file.buffer) return file.buffer;
  const handle = await open(file.path, "r");
  try {
    const head = Buffer.alloc(FILE_HEAD_BYTES);
    const { bytesRead } = await handle.read(head, 0, FILE_HEAD_BYTES, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

const removeUploadedFiles = (files: Express.Multer.File[]) => {
  for (const file of files)
    if (file.path) void rm(file.path, { force: true }).catch(() => undefined);
};

export const scanUploads = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const files: Express.Multer.File[] = req.file
      ? [req.file]
      : Array.isArray(req.files)
        ? req.files
        : Object.values(req.files ?? {}).flat();

    if (files.length === 0) return next();
    res.once("close", () => removeUploadedFiles(files));

    const user = req.user;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!user)
      return next(
        new HttpException(HttpStatusCode.Unauthorized, "Unauthorized"),
      );

    const uploadedAt = new Date().toISOString();

    for (const file of files) {
      const head = await readFileHead(file);
      if (
        (file.mimetype === "application/octet-stream" ||
          file.mimetype.startsWith("font/")) &&
        !isFontBuffer(head)
      )
        return next(
          new HttpException(HttpStatusCode.BadRequest, "File type not allowed"),
        );

      const isDeclaredMedia =
        file.mimetype.startsWith("image/") ||
        file.mimetype.startsWith("video/") ||
        file.mimetype.startsWith("audio/");
      const mediaType =
        detectMediaType(head) ?? (isDeclaredMedia ? file.mimetype : null);

      if (!mediaType) continue;

      const arachnidMatch = await checkArachnid(
        file.buffer ?? (await openAsBlob(file.path, { type: mediaType })),
        mediaType,
      );

      if (arachnidMatch) {
        reportToNCMEC({
          userId: user.id,
          username: user.username,
          email: user.email,
          ipAddress: getClientIp(req) ?? "unknown",
          uploadedAt,
          buffer: file.buffer ?? (await readFile(file.path)),
          filename: file.originalname,
        }).catch((err) => logger.error(`[NCMEC] Report failed`, err));

        return next(
          new HttpException(
            HttpStatusCode.BadRequest,
            "Upload rejected by content policy",
          ),
        );
      }
    }

    next();
  } catch (err) {
    next(err);
  }
};

export class Server {
  private readonly port: number;
  private readonly app = express();
  private readonly http = createServer(this.app);

  constructor() {
    this.port = isNaN(Number(process.env.REST_PORT))
      ? DEFAULT_PORT
      : Number(process.env.REST_PORT);
  }

  async start() {
    await this.init();

    this.http.listen(this.port, () => {
      logger.info(`Server is running on port ${this.port}`);
    });
  }

  async stop() {
    await closeHttpServer(this.http);
    logger.info(`Server is stopped`);
  }

  private initLoggerMiddleware() {
    this.app.use((req, res, next) => {
      if (req.path.startsWith("/health")) {
        return next();
      }

      if (req.path === "/favicon.ico") {
        return next();
      }

      const start = process.hrtime.bigint();

      res.on("finish", () => {
        const end = process.hrtime.bigint();
        const durationMs = Number(end - start) / 1e6;

        const status = res.statusCode;

        const ip = getClientIp(req) ?? "-";

        const contentLength = res.getHeader("content-length") || 0;

        const baseMessage = `${req.method} ${req.originalUrl} ${status} ${durationMs.toFixed(2)} ms`;

        let level: LogLevel = "info";
        if (status >= 500) level = "error";
        else if (status >= 400) level = "warn";

        const isSlow = durationMs > 1000;

        logger[level]({
          msg: baseMessage,
          method: req.method,
          url: req.originalUrl,
          status,
          duration: `${durationMs}ms`,
          ip,
          userAgent: req.headers["user-agent"],
          contentLength: Number(contentLength),
          slow: isSlow ? "Yes" : "No",
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          user: req.user ? `${req.user.id} (${req.user.username})` : "no user",
        });
      });

      next();
    });
  }

  private initHeadMiddlewares() {
    this.app.use(
      cors({
        origin:
          process.env.NODE_ENV === "development"
            ? "*"
            : [
                "http://localhost:5173",
                "http://127.0.0.1:5173",
                "https://mutualzz.com",
                "https://gateway.mutualzz.com",
                "http://localhost",
              ],
        credentials: true,
      }),
    );

    this.app.use((_, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("X-XSS-Protection", "1; mode=block");
      next();
    });
    this.app.set("etag", false);

    this.app.disable("x-powered-by");
    this.app.set("trust proxy", true);
  }

  private initSentry() {
    Sentry.setupExpressErrorHandler(this.app);

    this.app.post(
      `/sentry`,
      createLimiter(60_000, 120),
      bodyParser.raw({
        type: () => true,
        limit: "16mb",
      }),
      (...args) => SentryController.sentry(...args),
    );
  }

  private initMiddlewares() {
    this.app.use(helmet());
    this.app.use(authMiddleware);
    this.app.use(bodyParser.json());
    this.app.use(bodyParser.urlencoded({ extended: true }));
  }

  private async initRoutes() {
    const routesBaseDir = path.join(import.meta.dirname, "routes");

    logger.debug(`Loading routes from ${routesBaseDir}`);

    const routeFiles = await fg("**/*.routes.{ts,js,mjs}", {
      cwd: routesBaseDir,
      onlyFiles: true,
    });

    logger.debug(`Found ${routeFiles.length} route files`);

    for (const routeFile of routeFiles) {
      const fullPath = path.join(routesBaseDir, routeFile);
      const mod = (await import(pathToFileURL(fullPath).href)) as {
        default?: Router;
        middlewares?: any[];
      };

      const route = mod.default;
      if (!route || !(route instanceof Router)) {
        logger.warn(`Invalid or missing router in file: ${routeFile}`);
        continue;
      }

      const rawPath = routeFile.replace(/\.routes\.(ts|js|mjs)$/, "");

      const cleanedPath = rawPath
        .replace(/\/index$/, "") // remove trailing /index
        .split(/[/\\]/)
        .map((segment) => {
          if (segment.startsWith("[...") && segment.endsWith("]")) {
            return "*";
          }
          if (segment.startsWith("[") && segment.endsWith("]")) {
            return `:${segment.slice(1, -1)}`;
          }

          return segment;
        })
        .join("/");

      const routePath = "/" + cleanedPath;

      const middlewares = mod.middlewares ?? [];

      this.app.use(routePath, ...middlewares, route);
      logger.debug(
        `Route "${routePath}" loaded from "${routeFile}"${middlewares.length > 0 ? ` with middlewares: ${middlewares.map((m) => m.name).join(", ")}` : ""}`,
      );
    }
  }

  private initErrorHandling() {
    this.app.use(errorMiddleware);
  }

  private async init() {
    this.initHeadMiddlewares();
    this.initSentry();
    this.initMiddlewares();
    this.initLoggerMiddleware();
    this.app.use(requireAuthMiddleware);
    await this.initRoutes();
    this.initErrorHandling();
  }
}
