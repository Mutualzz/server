import {
  getSpaceChannelFollows,
  updateSpaceChannelFollows,
} from "@mutualzz/util/channelFollows.ts";
import { emitEvent, fireAndForgetAll, getMember } from "@mutualzz/util";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { patchSpaceChannelFollowsSchema } from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const validateSpaceParams = z.object({
  spaceId: z.string(),
});

const requireMember = async (spaceId: string, userId: string) => {
  if (!(await getMember(spaceId, userId, true))) {
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not a member of this space",
    );
  }
};

export default class SpaceChannelFollowsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      await requireMember(spaceId, user.id);

      const follows = await getSpaceChannelFollows(user.id, spaceId);
      res.status(HttpStatusCode.Success).json(follows);
    } catch (err) {
      next(err);
    }
  }

  static async patch(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = patchSpaceChannelFollowsSchema.parse(req.body);
      await requireMember(spaceId, user.id);

      const result = await updateSpaceChannelFollows(user.id, spaceId, body);

      fireAndForgetAll([
        {
          label: "event:SpaceChannelFollowsUpdate",
          run: () =>
            emitEvent({
              event: "SpaceChannelFollowsUpdate",
              user_id: user.id,
              data: result,
            }),
        },
      ]);

      res.status(HttpStatusCode.Success).json(result);
    } catch (err) {
      next(err);
    }
  }
}
