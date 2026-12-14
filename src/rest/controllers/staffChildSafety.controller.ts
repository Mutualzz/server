import { BitField, permissionFlags, spaceFlags } from "@mutualzz/bitfield";
import {
  channelsTable,
  childSafetyIncidentsTable,
  db,
  invitesTable,
  messagesTable,
  rolesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  spacesTable,
  staffActionsTable,
  usersTable,
} from "@mutualzz/database";
import type {
  APIChildSafetyIncident,
  APIChildSafetyIncidentDetail,
  APIChildSafetySpaceReview,
  APIChildSafetyUser,
  StaffActionType,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { requireFounder, requireStaff, Snowflake } from "@mutualzz/util";
import {
  validateStaffChildSafetyLegalHoldBody,
  validateStaffChildSafetyParams,
  validateStaffChildSafetyQuery,
} from "@mutualzz/validators";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  ne,
  sql,
  sum,
} from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const RECENT_UPLOAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const REVIEW_LIST_LIMIT = 50;
const MODERATOR_PERMISSIONS =
  permissionFlags.Administrator |
  permissionFlags.ManageSpace |
  permissionFlags.ManageMessages |
  permissionFlags.BanMembers;

const reviewUserColumns = {
  id: usersTable.id,
  username: usersTable.username,
  globalName: usersTable.globalName,
  avatar: usersTable.avatar,
  createdAt: usersTable.createdAt,
};

type IncidentRow = typeof childSafetyIncidentsTable.$inferSelect;
interface ReviewUserRow {
  id: bigint;
  username: string;
  globalName: string | null;
  avatar: string | null;
  createdAt: Date;
}

const serializeUser = (user: ReviewUserRow): APIChildSafetyUser => ({
  id: String(user.id),
  username: user.username,
  globalName: user.globalName,
  avatar: user.avatar,
  createdAt: user.createdAt,
});

const loadUsers = async (userIds: bigint[]) => {
  if (userIds.length === 0) return new Map<string, APIChildSafetyUser>();
  const users = await db
    .select(reviewUserColumns)
    .from(usersTable)
    .where(inArray(usersTable.id, [...new Set(userIds)]));
  return new Map(users.map((user) => [String(user.id), serializeUser(user)]));
};

const serializeIncidents = async (
  incidents: IncidentRow[],
): Promise<APIChildSafetyIncident[]> => {
  const users = await loadUsers(incidents.map((incident) => incident.userId));
  return incidents.map((incident) => ({
    id: String(incident.id),
    userId: String(incident.userId),
    user: users.get(String(incident.userId)) ?? null,
    ipAddress: incident.ipAddress,
    uploadedAt: incident.uploadedAt,
    filename: incident.filename,
    mimeType: incident.mimeType,
    sha256: incident.sha256,
    route: incident.route,
    spaceId: incident.spaceId ? String(incident.spaceId) : null,
    channelId: incident.channelId ? String(incident.channelId) : null,
    postId: incident.postId ? String(incident.postId) : null,
    detector: incident.detector,
    isTest: incident.isTest,
    quarantined: incident.quarantineKey !== null,
    ncmecReportId: incident.ncmecReportId,
    ncmecStatus: incident.ncmecStatus,
    ncmecAttempts: incident.ncmecAttempts,
    ncmecSubmittedAt: incident.ncmecSubmittedAt,
    lastError: incident.lastError,
    legalHold: incident.legalHold,
    legalHoldReason: incident.legalHoldReason,
    purgedAt: incident.purgedAt,
    createdAt: incident.createdAt,
  }));
};

const loadIncident = async (incidentId: string) => {
  const incident = await db.query.childSafetyIncidentsTable.findFirst({
    where: eq(childSafetyIncidentsTable.id, BigInt(incidentId)),
  });
  if (!incident)
    throw new HttpException(HttpStatusCode.NotFound, "Incident not found");
  return incident;
};

const buildSpaceReview = async (
  spaceId: bigint,
): Promise<APIChildSafetySpaceReview> => {
  const space = await db.query.spacesTable.findFirst({
    columns: {
      id: true,
      name: true,
      icon: true,
      ownerId: true,
      flags: true,
      createdAt: true,
    },
    where: eq(spacesTable.id, spaceId),
  });

  const moderatorRows = await db
    .selectDistinct({ userId: spaceMemberRolesTable.userId })
    .from(spaceMemberRolesTable)
    .innerJoin(rolesTable, eq(rolesTable.id, spaceMemberRolesTable.roleId))
    .where(
      and(
        eq(spaceMemberRolesTable.spaceId, spaceId),
        sql`(${rolesTable.allow} & ${MODERATOR_PERMISSIONS}) <> 0`,
      ),
    )
    .limit(REVIEW_LIST_LIMIT);

  const inviteRows = await db
    .select({
      userId: invitesTable.inviterId,
      invites: count(),
      uses: sum(invitesTable.uses).mapWith(Number),
    })
    .from(invitesTable)
    .where(
      and(eq(invitesTable.spaceId, spaceId), isNotNull(invitesTable.inviterId)),
    )
    .groupBy(invitesTable.inviterId)
    .orderBy(desc(sum(invitesTable.uses)))
    .limit(REVIEW_LIST_LIMIT);

  const uploaderRows = await db
    .select({ userId: messagesTable.authorId, messages: count() })
    .from(messagesTable)
    .innerJoin(channelsTable, eq(channelsTable.id, messagesTable.channelId))
    .where(
      and(
        eq(channelsTable.spaceId, spaceId),
        isNotNull(messagesTable.authorId),
        gt(
          messagesTable.createdAt,
          new Date(Date.now() - RECENT_UPLOAD_WINDOW_MS),
        ),
        sql`jsonb_array_length(${messagesTable.attachments}) > 0`,
      ),
    )
    .groupBy(messagesTable.authorId)
    .orderBy(desc(count()))
    .limit(REVIEW_LIST_LIMIT);

  const incidentMemberRows = await db
    .select({
      userId: childSafetyIncidentsTable.userId,
      incidents: count(),
    })
    .from(childSafetyIncidentsTable)
    .innerJoin(
      spaceMembersTable,
      and(
        eq(spaceMembersTable.userId, childSafetyIncidentsTable.userId),
        eq(spaceMembersTable.spaceId, spaceId),
      ),
    )
    .groupBy(childSafetyIncidentsTable.userId)
    .limit(REVIEW_LIST_LIMIT);

  const users = await loadUsers([
    ...(space ? [space.ownerId] : []),
    ...moderatorRows.map((row) => row.userId),
    ...inviteRows.flatMap((row) => (row.userId ? [row.userId] : [])),
    ...uploaderRows.flatMap((row) => (row.userId ? [row.userId] : [])),
    ...incidentMemberRows.map((row) => row.userId),
  ]);
  const userFor = (userId: bigint | null) =>
    userId ? (users.get(String(userId)) ?? null) : null;

  return {
    space: space
      ? {
          id: String(space.id),
          name: space.name,
          icon: space.icon,
          createdAt: space.createdAt,
          lockedDown: BitField.fromString(
            spaceFlags,
            space.flags.toString(),
          ).has("Lockdown"),
        }
      : null,
    owner: space ? userFor(space.ownerId) : null,
    moderators: moderatorRows.flatMap((row) => {
      const user = userFor(row.userId);
      return user ? [user] : [];
    }),
    inviteCreators: inviteRows.flatMap((row) => {
      const user = userFor(row.userId);
      return user ? [{ user, invites: row.invites, uses: row.uses ?? 0 }] : [];
    }),
    recentUploaders: uploaderRows.flatMap((row) => {
      const user = userFor(row.userId);
      return user ? [{ user, messages: row.messages }] : [];
    }),
    membersWithIncidents: incidentMemberRows.flatMap((row) => {
      const user = userFor(row.userId);
      return user ? [{ user, incidents: row.incidents }] : [];
    }),
  };
};

const logStaffAction = (
  actorId: string,
  incident: IncidentRow,
  action: StaffActionType,
  reason: string,
) =>
  db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: incident.userId,
    spaceId: incident.spaceId,
    action,
    reason: `Incident ${incident.id}: ${reason}`,
  });

export default class StaffChildSafetyController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);

      const { status, before, limit } = validateStaffChildSafetyQuery.parse(
        req.query,
      );

      const conditions = [];
      if (status)
        conditions.push(eq(childSafetyIncidentsTable.ncmecStatus, status));
      if (before)
        conditions.push(lt(childSafetyIncidentsTable.id, BigInt(before)));

      const incidents = await db
        .select()
        .from(childSafetyIncidentsTable)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(childSafetyIncidentsTable.id))
        .limit(limit);

      res
        .status(HttpStatusCode.Success)
        .json(await serializeIncidents(incidents));
    } catch (err) {
      next(err);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);

      const { incidentId } = validateStaffChildSafetyParams.parse(req.params);
      const incident = await loadIncident(incidentId);

      const otherIncidentsFromUser = await db
        .select()
        .from(childSafetyIncidentsTable)
        .where(
          and(
            eq(childSafetyIncidentsTable.userId, incident.userId),
            ne(childSafetyIncidentsTable.id, incident.id),
          ),
        )
        .orderBy(desc(childSafetyIncidentsTable.id))
        .limit(REVIEW_LIST_LIMIT);

      const sameIpIncidents =
        incident.ipAddress === "unknown"
          ? []
          : await db
              .select()
              .from(childSafetyIncidentsTable)
              .where(
                and(
                  eq(childSafetyIncidentsTable.ipAddress, incident.ipAddress),
                  ne(childSafetyIncidentsTable.userId, incident.userId),
                ),
              )
              .orderBy(desc(childSafetyIncidentsTable.id))
              .limit(REVIEW_LIST_LIMIT);

      const [serializedIncident] = await serializeIncidents([incident]);

      const detail: APIChildSafetyIncidentDetail = {
        incident: serializedIncident,
        otherIncidentsFromUser: await serializeIncidents(
          otherIncidentsFromUser,
        ),
        sameIpIncidents: await serializeIncidents(sameIpIncidents),
        spaceReview: incident.spaceId
          ? await buildSpaceReview(incident.spaceId)
          : null,
      };

      res.status(HttpStatusCode.Success).json(detail);
    } catch (err) {
      next(err);
    }
  }

  static async setLegalHold(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { incidentId } = validateStaffChildSafetyParams.parse(req.params);
      const { legalHold, reason } = validateStaffChildSafetyLegalHoldBody.parse(
        req.body,
      );
      if (!legalHold) requireFounder(actor);

      const incident = await loadIncident(incidentId);

      await db
        .update(childSafetyIncidentsTable)
        .set({ legalHold, legalHoldReason: legalHold ? reason : null })
        .where(eq(childSafetyIncidentsTable.id, incident.id));

      await logStaffAction(
        actor.id,
        incident,
        legalHold ? "child_safety.legal_hold" : "child_safety.legal_hold_clear",
        reason,
      );

      const [updated] = await serializeIncidents([
        await loadIncident(incidentId),
      ]);
      res.status(HttpStatusCode.Success).json(updated);
    } catch (err) {
      next(err);
    }
  }

  static async retry(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { incidentId } = validateStaffChildSafetyParams.parse(req.params);
      const incident = await loadIncident(incidentId);

      if (incident.ncmecStatus !== "failed")
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only failed reports can be retried",
        );
      if (!incident.quarantineKey)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This incident has no stored file to report",
        );

      await db
        .update(childSafetyIncidentsTable)
        .set({
          ncmecStatus: "pending",
          ncmecAttempts: 0,
          ncmecNextAttemptAt: new Date(),
        })
        .where(eq(childSafetyIncidentsTable.id, incident.id));

      await logStaffAction(
        actor.id,
        incident,
        "child_safety.retry",
        "Report queued again",
      );

      const [updated] = await serializeIncidents([
        await loadIncident(incidentId),
      ]);
      res.status(HttpStatusCode.Success).json(updated);
    } catch (err) {
      next(err);
    }
  }
}
