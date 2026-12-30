import { HttpStatusCode } from "@mutualzz/types";
import {
  addUserApp,
  listUserApps,
  removeUserApp,
} from "@mutualzz/util/userApps";
import { validateApplicationParams } from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

export default class MeAppsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      res
        .status(HttpStatusCode.Success)
        .json(await listUserApps(String(req.user.id)));
    } catch (error) {
      next(error);
    }
  }

  static async add(req: Request, res: Response, next: NextFunction) {
    try {
      const { applicationId } = validateApplicationParams.parse(req.params);
      const { app, isNew } = await addUserApp(
        String(req.user.id),
        applicationId,
      );

      res
        .status(isNew ? HttpStatusCode.Created : HttpStatusCode.Success)
        .json(app);
    } catch (error) {
      next(error);
    }
  }

  static async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const { applicationId } = validateApplicationParams.parse(req.params);
      await removeUserApp(String(req.user.id), applicationId);

      res.status(HttpStatusCode.Success).json({ id: applicationId });
    } catch (error) {
      next(error);
    }
  }
}
