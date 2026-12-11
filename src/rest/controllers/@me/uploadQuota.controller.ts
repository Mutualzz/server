import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  getUploadQuota,
  hasExemptUserFlag,
  isPartneredChannel,
} from "@mutualzz/util/uploadQuota";
import type { NextFunction, Request, Response } from "express";

const SNOWFLAKE = /^\d{1,20}$/;

export default class UploadQuotaController {
  static async get(request: Request, response: Response, next: NextFunction) {
    try {
      const user = request.user;
      if (!user)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      const channelId =
        typeof request.query.channelId === "string"
          ? request.query.channelId
          : undefined;
      if (channelId !== undefined && !SNOWFLAKE.test(channelId))
        throw new HttpException(HttpStatusCode.BadRequest, "Invalid channel");

      const exempt =
        hasExemptUserFlag(user.flags) || (await isPartneredChannel(channelId));

      response.json(await getUploadQuota(user.id, exempt));
    } catch (error) {
      next(error);
    }
  }
}
