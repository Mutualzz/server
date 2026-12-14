import { spaceFlags } from "@mutualzz/bitfield";
import { db, spaceDiscoveryApplicationsTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode, type APISpace } from "@mutualzz/types";
import { requireSpacePermissions, Snowflake } from "@mutualzz/util";
import {
  buildDiscoveryState,
  discoveryReapplyBlockedUntil,
  evaluateDiscoveryRequirements,
  loadLatestDiscoveryApplication,
  notifyStaffOfDiscoveryApplication,
  setSpaceDiscoverable,
} from "@mutualzz/util/spaceDiscovery";
import {
  validateSpaceDiscoveryApplyBody,
  validateSpaceDiscoveryParams,
} from "@mutualzz/validators";
import { and, eq, inArray } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const requireOwner = (space: APISpace, userId: string) => {
  if (String(space.ownerId) !== String(userId))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Only the owner can manage Explore listing",
    );
};

const isUniqueViolation = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: string }).code === "23505";

export default class SpaceDiscoveryController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { spaceId } = validateSpaceDiscoveryParams.parse(req.params);
      const { space } = await requireSpacePermissions({
        spaceId,
        userId: req.user.id,
        needed: ["ManageSpace"],
      });

      res.status(HttpStatusCode.Success).json(await buildDiscoveryState(space));
    } catch (error) {
      next(error);
    }
  }

  static async apply(req: Request, res: Response, next: NextFunction) {
    try {
      const { spaceId } = validateSpaceDiscoveryParams.parse(req.params);
      const { space } = await requireSpacePermissions({
        spaceId,
        userId: req.user.id,
        needed: ["ManageSpace"],
      });
      requireOwner(space, req.user.id);

      const { pitch } = validateSpaceDiscoveryApplyBody.parse(req.body);

      const latest = await loadLatestDiscoveryApplication(spaceId);
      if (latest?.status === "pending")
        throw new HttpException(
          HttpStatusCode.Conflict,
          "You already have an application under review",
        );
      if (latest?.status === "approved")
        throw new HttpException(
          HttpStatusCode.Conflict,
          "This space is already listed in Explore",
        );
      if (discoveryReapplyBlockedUntil(latest))
        throw new HttpException(
          HttpStatusCode.RateLimit,
          "You can't apply again yet",
        );

      const requirements = await evaluateDiscoveryRequirements(space);
      if (!requirements.every((requirement) => requirement.met))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This space doesn't meet the Explore requirements yet",
        );

      try {
        await db.insert(spaceDiscoveryApplicationsTable).values({
          id: BigInt(Snowflake.generate()),
          spaceId: BigInt(spaceId),
          userId: BigInt(req.user.id),
          pitch,
        });
      } catch (error) {
        if (isUniqueViolation(error))
          throw new HttpException(
            HttpStatusCode.Conflict,
            "You already have an application under review",
          );
        throw error;
      }

      notifyStaffOfDiscoveryApplication(spaceId, space.name);

      res.status(HttpStatusCode.Created).json(await buildDiscoveryState(space));
    } catch (error) {
      next(error);
    }
  }

  static async withdraw(req: Request, res: Response, next: NextFunction) {
    try {
      const { spaceId } = validateSpaceDiscoveryParams.parse(req.params);
      const { space } = await requireSpacePermissions({
        spaceId,
        userId: req.user.id,
        needed: ["ManageSpace"],
      });
      requireOwner(space, req.user.id);

      const [withdrawn] = await db
        .update(spaceDiscoveryApplicationsTable)
        .set({ status: "withdrawn" })
        .where(
          and(
            eq(spaceDiscoveryApplicationsTable.spaceId, BigInt(spaceId)),
            inArray(spaceDiscoveryApplicationsTable.status, [
              "pending",
              "approved",
            ]),
          ),
        )
        .returning();

      if (!withdrawn)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "There is no application or listing to withdraw",
        );

      const isListed = (BigInt(space.flags) & spaceFlags.Discoverable) !== 0n;
      const updatedSpace = isListed
        ? await setSpaceDiscoverable(spaceId, false)
        : space;

      res
        .status(HttpStatusCode.Success)
        .json(await buildDiscoveryState(updatedSpace));
    } catch (error) {
      next(error);
    }
  }
}
