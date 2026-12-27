import { deleteCache, invalidateCache } from "@mutualzz/cache";
import { permissionFlags } from "@mutualzz/bitfield";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  emitEvent,
  fireAndForgetAll,
  getMember,
  getSpaceHydrated,
} from "@mutualzz/util";
import { VoiceRemote } from "@mutualzz/gateway";
import { getSpaceChannelFollows } from "@mutualzz/util/channelFollows.ts";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog.ts";
import {
  applyMemberOnboarding,
  assertOnboardingValid,
  getSpaceOnboarding,
  saveSpaceOnboarding,
} from "@mutualzz/util/spaceOnboarding.ts";
import { getActorTopRolePosition } from "@mutualzz/rest/util";
import {
  putMemberOnboardingSchema,
  putSpaceOnboardingSchema,
} from "@mutualzz/validators";
import type { APISpaceOnboarding } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const validateSpaceParams = z.object({
  spaceId: z.string(),
});

const auditSnapshot = (onboarding: APISpaceOnboarding) => ({
  enabled: onboarding.enabled,
  mode: onboarding.mode,
  defaultChannelIds: onboarding.defaultChannelIds,
  prompts: onboarding.prompts.map((prompt) => prompt.title),
});

export default class SpaceOnboardingController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      if (!(await getMember(spaceId, user.id, true)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );

      res
        .status(HttpStatusCode.Success)
        .json(await getSpaceOnboarding(spaceId, user.id));
    } catch (err) {
      next(err);
    }
  }

  static async put(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = putSpaceOnboardingSchema.parse(req.body);

      const { space, permissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace", "ManageRoles"],
      });
      const hydrated = await getSpaceHydrated(space.id);
      if (!hydrated)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const isOwner = BigInt(user.id) === BigInt(space.ownerId);
      const isAdmin =
        (permissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;
      const topRolePosition =
        isOwner || isAdmin
          ? Infinity
          : await getActorTopRolePosition(spaceId, user.id);

      await assertOnboardingValid(hydrated, body, {
        isOwner,
        isAdmin,
        topRolePosition,
      });

      const before = await getSpaceOnboarding(spaceId);
      const saved = await saveSpaceOnboarding(spaceId, body);

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "onboarding.update",
        changes: diffAuditChanges(auditSnapshot(before), auditSnapshot(saved)),
        reason: auditReason(req),
      });

      res
        .status(HttpStatusCode.Success)
        .json(await getSpaceOnboarding(spaceId, user.id));
    } catch (err) {
      next(err);
    }
  }

  static async putMe(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const { optionIds } = putMemberOnboardingSchema.parse(req.body);

      if (!(await getMember(spaceId, user.id, true)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );
      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const result = await applyMemberOnboarding(space, user.id, optionIds);

      for (const role of result.addedRoles)
        recordSpaceAudit({
          spaceId: space.id,
          actorId: user.id,
          action: "member.role_add",
          targetId: user.id,
          metadata: { roleId: role.id, roleName: role.name, onboarding: true },
        });
      for (const role of result.removedRoles)
        recordSpaceAudit({
          spaceId: space.id,
          actorId: user.id,
          action: "member.role_remove",
          targetId: user.id,
          metadata: { roleId: role.id, roleName: role.name, onboarding: true },
        });

      await Promise.all([
        deleteCache("spaceMember", `${space.id}:${user.id}`),
        invalidateCache("spaceMembers", space.id),
        invalidateCache("spaceHydrated", space.id),
        invalidateCache("memberRoles", space.id),
      ]);

      res.status(HttpStatusCode.Success).json(result.onboarding);

      const rolesChanged =
        result.addedRoles.length > 0 || result.removedRoles.length > 0;
      fireAndForgetAll([
        ...(rolesChanged
          ? [
              {
                label: "voice:recheck",
                run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
              },
            ]
          : []),
        ...result.addedRoles.map((role) => ({
          label: "event:SpaceMemberRoleAdd",
          run: () =>
            emitEvent({
              event: "SpaceMemberRoleAdd",
              space_id: space.id,
              data: { spaceId: space.id, userId: user.id, roleId: role.id },
            }),
        })),
        ...result.removedRoles.map((role) => ({
          label: "event:SpaceMemberRoleRemove",
          run: () =>
            emitEvent({
              event: "SpaceMemberRoleRemove",
              space_id: space.id,
              data: { spaceId: space.id, userId: user.id, roleId: role.id },
            }),
        })),
        {
          label: "event:SpaceMemberUpdate",
          run: async () => {
            const member = await getMember(space.id, user.id);
            if (!member) return;
            await emitEvent({
              event: "SpaceMemberUpdate",
              space_id: space.id,
              data: member,
            });
          },
        },
        ...(result.followsChanged
          ? [
              {
                label: "event:SpaceChannelFollowsUpdate",
                run: async () =>
                  emitEvent({
                    event: "SpaceChannelFollowsUpdate",
                    user_id: user.id,
                    data: await getSpaceChannelFollows(user.id, space.id),
                  }),
              },
            ]
          : []),
      ]);
    } catch (err) {
      next(err);
    }
  }
}
