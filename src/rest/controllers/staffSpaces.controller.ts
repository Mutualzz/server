import { HttpStatusCode } from "@mutualzz/types";
import { requireStaff } from "@mutualzz/util";
import { setSpaceNsfwByStaff } from "@mutualzz/util/nsfwScan/staffActions";
import {
  validateSpaceUpdateParams,
  validateStaffNsfwBody,
} from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

export default class StaffSpacesController {
  static async setNsfw(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { spaceId } = validateSpaceUpdateParams.parse(req.params);
      const { nsfw, locked, reason } = validateStaffNsfwBody.parse(req.body);

      const space = await setSpaceNsfwByStaff(spaceId, {
        nsfw,
        locked,
        actorId: actor.id,
        reason,
      });

      res.status(HttpStatusCode.Success).json({
        spaceId: space.id.toString(),
        nsfw: space.nsfw,
        flags: space.flags.toString(),
      });
    } catch (err) {
      next(err);
    }
  }
}
