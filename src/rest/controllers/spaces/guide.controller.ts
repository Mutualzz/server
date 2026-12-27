import { HttpException, HttpStatusCode } from "@mutualzz/types";
import type { APISpaceGuide } from "@mutualzz/types";
import { getMember, getSpaceHydrated } from "@mutualzz/util";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog.ts";
import {
  assertSpaceGuideValid,
  completeSpaceGuideTodo,
  getSpaceGuide,
  saveSpaceGuide,
  type SpaceGuideImageFile,
  spaceGuideResourceImages,
} from "@mutualzz/util/spaceGuide.ts";
import {
  imageFileValidator,
  putSpaceGuideSchema,
  zJsonString,
} from "@mutualzz/validators";
import { SPACE_GUIDE_MAX_RESOURCES } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const validateSpaceParams = z.object({
  spaceId: z.string(),
});

const validateTodoParams = z.object({
  spaceId: z.string(),
  todoId: z.string().regex(/^\d+$/),
});

export const SPACE_GUIDE_RESOURCE_IMAGE_FIELDS = Array.from(
  { length: SPACE_GUIDE_MAX_RESOURCES },
  (_, index) => `resourceImage${index}`,
);

const auditSnapshot = (guide: APISpaceGuide) => ({
  enabled: guide.enabled,
  welcomeAuthorId: guide.welcomeAuthorId,
  welcomeMessage: guide.welcomeMessage,
  todos: guide.todos.map((todo) => todo.title),
  resources: guide.resources.map((resource) => resource.title),
});

const assertMember = async (spaceId: string, userId: string) => {
  if (!(await getMember(spaceId, userId, true)))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You are not a member of this space",
    );
};

export default class SpaceGuideController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      await assertMember(spaceId, user.id);

      res
        .status(HttpStatusCode.Success)
        .json(await getSpaceGuide(spaceId, user.id));
    } catch (err) {
      next(err);
    }
  }

  static async put(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = putSpaceGuideSchema.parse(
        typeof req.body.payload === "string"
          ? zJsonString.parse(req.body.payload)
          : req.body,
      );

      const { space } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace"],
      });
      const hydrated = await getSpaceHydrated(space.id);
      if (!hydrated)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const uploadedFiles = (req.files ?? {}) as Partial<
        Record<string, Express.Multer.File[]>
      >;
      const resourceImageFiles = new Map<number, SpaceGuideImageFile>();
      SPACE_GUIDE_RESOURCE_IMAGE_FIELDS.forEach((field, index) => {
        const file = imageFileValidator
          .optional()
          .parse(uploadedFiles[field]?.[0]);
        if (file) resourceImageFiles.set(index, file);
      });

      await assertSpaceGuideValid(
        hydrated,
        body,
        new Set(await spaceGuideResourceImages(spaceId)),
      );

      const before = await getSpaceGuide(spaceId);
      await saveSpaceGuide(spaceId, body, resourceImageFiles);
      const saved = await getSpaceGuide(spaceId, user.id);

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "guide.update",
        changes: diffAuditChanges(auditSnapshot(before), auditSnapshot(saved)),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(saved);
    } catch (err) {
      next(err);
    }
  }

  static async completeTodo(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, todoId } = validateTodoParams.parse(req.params);
      await assertMember(spaceId, user.id);

      await completeSpaceGuideTodo(spaceId, user.id, todoId);

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }
}
