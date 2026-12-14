import {
  db,
  spaceDiscoveryApplicationsTable,
  staffActionsTable,
} from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APIStaffSpaceDiscoveryApplication,
  type SpaceDiscoveryStatus,
  type StaffActionType,
} from "@mutualzz/types";
import {
  attachMemberCounts,
  execNormalized,
  execNormalizedMany,
  requireStaff,
  Snowflake,
} from "@mutualzz/util";
import {
  evaluateDiscoveryRequirements,
  notifyDiscoveryOwner,
  setSpaceDiscoverable,
} from "@mutualzz/util/spaceDiscovery";
import {
  validateStaffDiscoveryDelistBody,
  validateStaffDiscoveryParams,
  validateStaffDiscoveryQuery,
  validateStaffDiscoveryRejectBody,
} from "@mutualzz/validators";
import { and, desc, eq, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const staffUserColumns = {
  id: true,
  username: true,
  globalName: true,
  avatar: true,
} as const;

const applicationWith = {
  space: {
    columns: {
      id: true,
      name: true,
      icon: true,
      banner: true,
      bannerColor: true,
      description: true,
      traits: true,
      gameIds: true,
      locale: true,
      flags: true,
      nsfw: true,
      memberCount: true,
      createdAt: true,
      ownerId: true,
    },
  },
  user: { columns: staffUserColumns },
  reviewedBy: { columns: staffUserColumns },
} as const;

type LoadedApplication = Omit<
  APIStaffSpaceDiscoveryApplication,
  "requirements"
>;

const withDetails = async (
  applications: LoadedApplication[],
): Promise<APIStaffSpaceDiscoveryApplication[]> => {
  const spaces = await attachMemberCounts(
    applications.map((application) => application.space),
  );

  return Promise.all(
    applications.map(async (application, index) => {
      const space = spaces[index] ?? application.space;
      return {
        ...application,
        space,
        requirements: await evaluateDiscoveryRequirements(space),
      };
    }),
  );
};

const loadApplication = async (applicationId: bigint) => {
  const application = await execNormalized<LoadedApplication | null>(
    db.query.spaceDiscoveryApplicationsTable
      .findFirst({
        where: eq(spaceDiscoveryApplicationsTable.id, applicationId),
        with: applicationWith,
      })
      .then((row) => row ?? null),
  );
  if (!application)
    throw new HttpException(HttpStatusCode.NotFound, "Application not found");

  const [detailed] = await withDetails([application]);
  return detailed;
};

const transition = async ({
  applicationId,
  from,
  to,
  actorId,
  reason,
  action,
}: {
  applicationId: string;
  from: SpaceDiscoveryStatus;
  to: SpaceDiscoveryStatus;
  actorId: string;
  reason: string | null;
  action: StaffActionType;
}) =>
  db.transaction(async (transaction) => {
    const [row] = await transaction
      .update(spaceDiscoveryApplicationsTable)
      .set({
        status: to,
        staffResponse: reason,
        reviewedById: BigInt(actorId),
        reviewedAt: new Date(),
      })
      .where(
        and(
          eq(spaceDiscoveryApplicationsTable.id, BigInt(applicationId)),
          eq(spaceDiscoveryApplicationsTable.status, from),
        ),
      )
      .returning();

    if (!row)
      throw new HttpException(
        HttpStatusCode.Conflict,
        "This application was already handled",
      );

    await transaction.insert(staffActionsTable).values({
      id: BigInt(Snowflake.generate()),
      actorId: BigInt(actorId),
      targetId: row.userId,
      spaceId: row.spaceId,
      action,
      reason,
    });

    return row;
  });

export default class StaffDiscoveryController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { status, before, limit } = validateStaffDiscoveryQuery.parse(
        req.query,
      );

      const applications = await execNormalizedMany<LoadedApplication>(
        db.query.spaceDiscoveryApplicationsTable.findMany({
          where: and(
            eq(spaceDiscoveryApplicationsTable.status, status),
            before
              ? lt(spaceDiscoveryApplicationsTable.id, BigInt(before))
              : undefined,
          ),
          orderBy: desc(spaceDiscoveryApplicationsTable.id),
          limit,
          with: applicationWith,
        }),
      );

      res.status(HttpStatusCode.Success).json({
        applications: await withDetails(applications),
        hasMore: applications.length === limit,
      });
    } catch (error) {
      next(error);
    }
  }

  static async approve(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { applicationId } = validateStaffDiscoveryParams.parse(req.params);

      const reviewed = await transition({
        applicationId,
        from: "pending",
        to: "approved",
        actorId: req.user.id,
        reason: null,
        action: "space.discovery_approve",
      });

      const spaceId = reviewed.spaceId.toString();
      const space = await setSpaceDiscoverable(spaceId, true);

      notifyDiscoveryOwner(
        space.ownerId.toString(),
        "space_discovery_approved",
        {
          spaceId,
          spaceName: space.name,
        },
      );

      res
        .status(HttpStatusCode.Success)
        .json(await loadApplication(reviewed.id));
    } catch (error) {
      next(error);
    }
  }

  static async reject(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { applicationId } = validateStaffDiscoveryParams.parse(req.params);
      const { reason } = validateStaffDiscoveryRejectBody.parse(req.body ?? {});

      const reviewed = await transition({
        applicationId,
        from: "pending",
        to: "rejected",
        actorId: req.user.id,
        reason: reason || null,
        action: "space.discovery_reject",
      });

      const application = await loadApplication(reviewed.id);

      notifyDiscoveryOwner(
        application.space.ownerId.toString(),
        "space_discovery_rejected",
        {
          spaceId: reviewed.spaceId.toString(),
          spaceName: application.space.name,
          ...(reason ? { reason } : {}),
        },
      );

      res.status(HttpStatusCode.Success).json(application);
    } catch (error) {
      next(error);
    }
  }

  static async delist(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { applicationId } = validateStaffDiscoveryParams.parse(req.params);
      const { reason } = validateStaffDiscoveryDelistBody.parse(req.body ?? {});

      const reviewed = await transition({
        applicationId,
        from: "approved",
        to: "delisted",
        actorId: req.user.id,
        reason,
        action: "space.discovery_delist",
      });

      const spaceId = reviewed.spaceId.toString();
      const space = await setSpaceDiscoverable(spaceId, false);

      notifyDiscoveryOwner(
        space.ownerId.toString(),
        "space_discovery_delisted",
        {
          spaceId,
          spaceName: space.name,
          reason,
        },
      );

      res
        .status(HttpStatusCode.Success)
        .json(await loadApplication(reviewed.id));
    } catch (error) {
      next(error);
    }
  }
}
