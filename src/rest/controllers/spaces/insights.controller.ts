import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import { getSpaceInsights } from "@mutualzz/util/spaceInsightsQuery";
import {
  validateSpaceInsightsParams,
  validateSpaceInsightsQuery,
} from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

export default class SpaceInsightsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceInsightsParams.parse(req.params);
      const { range } = validateSpaceInsightsQuery.parse(req.query);

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ViewSpaceInsights"],
      });

      res.json(await getSpaceInsights(spaceId, range));
    } catch (err) {
      next(err);
    }
  }
}
