import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { attachSpaceTheme, emitEvent, getMember } from "@mutualzz/util";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog.ts";
import {
  acceptSpaceRules,
  getSpaceRules,
  saveSpaceRules,
} from "@mutualzz/util/spaceRules.ts";
import { putSpaceRulesSchema } from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const validateSpaceParams = z.object({
  spaceId: z.string(),
});

export default class SpaceRulesController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      if (!(await getMember(spaceId, user.id, true)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );

      res.status(HttpStatusCode.Success).json(await getSpaceRules(spaceId));
    } catch (err) {
      next(err);
    }
  }

  static async put(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = putSpaceRulesSchema.parse(req.body);

      const { space } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace"],
      });

      const before = await getSpaceRules(space.id);
      const updatedSpace = await saveSpaceRules(space.id, body);
      if (!updatedSpace)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");
      const saved = await getSpaceRules(space.id);

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "rules.update",
        changes: diffAuditChanges(before, saved, ["enabled", "rules"]),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(saved);

      if (before.enabled !== saved.enabled)
        void emitEvent({
          event: "SpaceUpdate",
          space_id: updatedSpace.id,
          data: await attachSpaceTheme(updatedSpace),
        });
    } catch (err) {
      next(err);
    }
  }

  static async accept(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      if (!(await getMember(spaceId, user.id, true)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );

      const changed = await acceptSpaceRules(spaceId, user.id);
      const member = await getMember(spaceId, user.id);

      res.status(HttpStatusCode.Success).json(member);

      if (changed && member)
        void emitEvent({
          event: "SpaceMemberUpdate",
          space_id: spaceId,
          data: member,
        });
    } catch (err) {
      next(err);
    }
  }
}
