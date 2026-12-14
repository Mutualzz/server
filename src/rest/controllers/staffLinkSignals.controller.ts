import { BitField, spaceFlags, userFlags } from "@mutualzz/bitfield";
import {
  db,
  linkSignalsTable,
  spacesTable,
  staffActionsTable,
  usersTable,
} from "@mutualzz/database";
import type { APIChildSafetyUser, APILinkSignal } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { requireStaff, Snowflake } from "@mutualzz/util";
import {
  validateStaffLinkSignalParams,
  validateStaffLinkSignalQuery,
} from "@mutualzz/validators";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

type LinkSignalRow = typeof linkSignalsTable.$inferSelect;

const ratioOf = (row: LinkSignalRow) =>
  row.total > 0 ? row.bareLinkCount / row.total : 0;

const toReviewUser = (user: {
  id: bigint;
  username: string;
  globalName: string | null;
  avatar: string | null;
  createdAt: Date;
}): APIChildSafetyUser => ({
  id: String(user.id),
  username: user.username,
  globalName: user.globalName,
  avatar: user.avatar,
  createdAt: user.createdAt,
});

const loadUsersById = async (userIds: bigint[]) => {
  if (userIds.length === 0) return new Map();
  const users = await db
    .select({
      id: usersTable.id,
      username: usersTable.username,
      globalName: usersTable.globalName,
      avatar: usersTable.avatar,
      createdAt: usersTable.createdAt,
      flags: usersTable.flags,
    })
    .from(usersTable)
    .where(inArray(usersTable.id, [...new Set(userIds)]));
  return new Map(users.map((user) => [String(user.id), user]));
};

const serializeSignals = async (
  rows: LinkSignalRow[],
): Promise<APILinkSignal[]> => {
  const spaceIds = rows
    .filter((row) => row.subjectType === "space")
    .map((row) => row.subjectId);
  const spaces =
    spaceIds.length > 0
      ? await db
          .select({
            id: spacesTable.id,
            name: spacesTable.name,
            icon: spacesTable.icon,
            flags: spacesTable.flags,
          })
          .from(spacesTable)
          .where(inArray(spacesTable.id, spaceIds))
      : [];
  const spacesById = new Map(spaces.map((space) => [String(space.id), space]));

  const users = await loadUsersById([
    ...rows
      .filter((row) => row.subjectType === "user")
      .map((row) => row.subjectId),
    ...rows.flatMap((row) => (row.reviewedById ? [row.reviewedById] : [])),
  ]);

  return rows.map((row) => {
    const subjectId = String(row.subjectId);
    const space =
      row.subjectType === "space" ? spacesById.get(subjectId) : undefined;
    const user = row.subjectType === "user" ? users.get(subjectId) : undefined;
    const reviewer = row.reviewedById
      ? users.get(String(row.reviewedById))
      : undefined;

    return {
      subjectType: row.subjectType,
      subjectId,
      space: space
        ? {
            id: subjectId,
            name: space.name,
            icon: space.icon,
            lockedDown: BitField.fromString(
              spaceFlags,
              space.flags.toString(),
            ).has("Lockdown"),
          }
        : null,
      user: user
        ? {
            ...toReviewUser(user),
            disabled: BitField.fromString(userFlags, user.flags.toString()).has(
              "Disabled",
            ),
          }
        : null,
      total: row.total,
      bareLinkCount: row.bareLinkCount,
      ratio: ratioOf(row),
      authors: row.authors,
      topDomains: row.topDomains,
      flagged: row.flagged,
      firstFlaggedAt: row.firstFlaggedAt,
      computedAt: row.computedAt,
      reviewedAt: row.reviewedAt,
      reviewedBy: reviewer ? toReviewUser(reviewer) : null,
    };
  });
};

const loadSignal = (type: "space" | "user", subjectId: string) =>
  db.query.linkSignalsTable.findFirst({
    where: and(
      eq(linkSignalsTable.subjectType, type),
      eq(linkSignalsTable.subjectId, BigInt(subjectId)),
    ),
  });

export default class StaffLinkSignalsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);

      const { type, offset, limit } = validateStaffLinkSignalQuery.parse(
        req.query,
      );

      const rows = await db
        .select()
        .from(linkSignalsTable)
        .where(
          and(
            eq(linkSignalsTable.subjectType, type),
            eq(linkSignalsTable.flagged, true),
          ),
        )
        .orderBy(
          sql`${linkSignalsTable.reviewedAt} is not null`,
          desc(
            sql`${linkSignalsTable.bareLinkCount}::real / greatest(${linkSignalsTable.total}, 1)`,
          ),
          asc(linkSignalsTable.subjectId),
        )
        .offset(offset)
        .limit(limit);

      res.status(HttpStatusCode.Success).json(await serializeSignals(rows));
    } catch (err) {
      next(err);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);

      const { type, subjectId } = validateStaffLinkSignalParams.parse(
        req.params,
      );
      const row = await loadSignal(type, subjectId);

      res
        .status(HttpStatusCode.Success)
        .json(row ? (await serializeSignals([row]))[0] : null);
    } catch (err) {
      next(err);
    }
  }

  static async review(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { type, subjectId } = validateStaffLinkSignalParams.parse(
        req.params,
      );
      const row = await loadSignal(type, subjectId);
      if (!row)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "No link signal for this subject",
        );

      await db
        .update(linkSignalsTable)
        .set({
          reviewedAt: new Date(),
          reviewedById: BigInt(actor.id),
          reviewedRatio: ratioOf(row),
        })
        .where(
          and(
            eq(linkSignalsTable.subjectType, type),
            eq(linkSignalsTable.subjectId, row.subjectId),
          ),
        );

      await db.insert(staffActionsTable).values({
        id: BigInt(Snowflake.generate()),
        actorId: BigInt(actor.id),
        targetId: type === "user" ? row.subjectId : null,
        spaceId: type === "space" ? row.subjectId : null,
        action: "child_safety.link_signal_review",
        reason: `Link signal reviewed: ${row.bareLinkCount} of ${row.total} bare file-host links`,
      });

      const updated = await loadSignal(type, subjectId);
      res
        .status(HttpStatusCode.Success)
        .json((await serializeSignals(updated ? [updated] : []))[0] ?? null);
    } catch (err) {
      next(err);
    }
  }
}
