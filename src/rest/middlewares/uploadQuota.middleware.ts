import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  getUploadQuota,
  hasExemptUserFlag,
  isOverUploadLimit,
  isPartneredChannel,
  recordUpload,
  reserveUpload,
  settleUpload,
} from "@mutualzz/util/uploadQuota";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../Logger";

const PAYLOAD_TOO_LARGE = 413;

const storedBytes = (request: Request) => {
  const files: Express.Multer.File[] = Array.isArray(request.files)
    ? request.files
    : Object.values(request.files ?? {}).flat();
  return files.reduce((total, file) => total + file.size, 0);
};

const uploadQuotaMiddleware = async (
  request: Request,
  response: Response,
  next: NextFunction,
) => {
  try {
    if (!request.is("multipart/form-data")) return next();

    const user = request.user;
    if (!user)
      return next(
        new HttpException(HttpStatusCode.Unauthorized, "Unauthorized"),
      );

    if (
      hasExemptUserFlag(user.flags) ||
      (await isPartneredChannel(
        typeof request.params.channelId === "string"
          ? request.params.channelId
          : undefined,
      ))
    )
      return next();

    const refuse = async () =>
      response.status(PAYLOAD_TOO_LARGE).json({
        message: "Daily upload limit reached",
        code: "UPLOAD_LIMIT",
        quota: await getUploadQuota(user.id, false),
      });

    const declaredBytes = Number(request.headers["content-length"]);
    if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) {
      if (await isOverUploadLimit(user.id)) return refuse();
      response.once("finish", () => {
        if (response.statusCode >= 400) return;
        recordUpload(user.id, storedBytes(request)).catch((error: unknown) =>
          logger.error("Failed to record an upload", error),
        );
      });
      return next();
    }

    const reservation = await reserveUpload(user.id, declaredBytes);
    if (!reservation) return refuse();

    let settled = false;
    const settle = (bytes: number) => {
      if (settled) return;
      settled = true;
      settleUpload(reservation, bytes).catch((error: unknown) =>
        logger.error("Failed to settle an upload reservation", error),
      );
    };

    response.once("finish", () =>
      settle(response.statusCode < 400 ? storedBytes(request) : 0),
    );
    response.once("close", () => settle(0));

    next();
  } catch (error) {
    next(error);
  }
};

export default uploadQuotaMiddleware;
