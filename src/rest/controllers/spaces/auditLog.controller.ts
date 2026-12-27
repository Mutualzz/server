import { db, spaceAuditLogTable, usersTable } from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APISpaceAuditLogEntry,
  type APISpaceAuditLogPage,
  type APIUser,
} from "@mutualzz/types";
import {
  execNormalizedMany,
  getSpace,
  publicUserColumns,
} from "@mutualzz/util";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import { isStaff } from "@mutualzz/util/permissions/staff";
import {
  validateSpaceAuditLogParams,
  validateSpaceAuditLogQuery,
} from "@mutualzz/validators";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const userTargetActions = new Set<string>([
  "member.role_add",
  "member.role_remove",
  "member.kick",
  "member.ban",
  "member.unban",
  "member.voice_update",
  "automod.block_message",
  "automod.alert",
  "automod.timeout",
]);

const involvedUserIds = (entries: APISpaceAuditLogEntry[]) => {
  const userIds = new Set<string>();
  for (const entry of entries) {
    if (entry.actorId) userIds.add(String(entry.actorId));
    if (entry.targetId && userTargetActions.has(entry.action))
      userIds.add(entry.targetId);
    if (
      entry.metadata.targetType === "member" &&
      typeof entry.metadata.overwriteTargetId === "string"
    )
      userIds.add(entry.metadata.overwriteTargetId);
    if (typeof entry.metadata.authorId === "string")
      userIds.add(entry.metadata.authorId);
  }
  return [...userIds].filter((userId) => /^\d{1,19}$/.test(userId));
};

export default class SpaceAuditLogController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceAuditLogParams.parse(req.params);
      const { before, userId, action, limit } =
        validateSpaceAuditLogQuery.parse(req.query);

      if (isStaff(user)) {
        if (!(await getSpace(spaceId)))
          throw new HttpException(HttpStatusCode.NotFound, "Space not found");
      } else {
        await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["ViewAuditLog"],
        });
      }

      const rows = await execNormalizedMany<APISpaceAuditLogEntry>(
        db
          .select()
          .from(spaceAuditLogTable)
          .where(
            and(
              eq(spaceAuditLogTable.spaceId, BigInt(spaceId)),
              before ? lt(spaceAuditLogTable.id, BigInt(before)) : undefined,
              userId
                ? eq(spaceAuditLogTable.actorId, BigInt(userId))
                : undefined,
              action ? eq(spaceAuditLogTable.action, action) : undefined,
            ),
          )
          .orderBy(desc(spaceAuditLogTable.id))
          .limit(limit + 1),
      );

      const entries = rows.slice(0, limit);
      const userIds = involvedUserIds(entries);

      const users = userIds.length
        ? await execNormalizedMany<APIUser>(
            db.query.usersTable.findMany({
              columns: publicUserColumns,
              where: inArray(usersTable.id, userIds.map(BigInt)),
            }),
          )
        : [];

      const page: APISpaceAuditLogPage = {
        entries,
        users,
        hasMore: rows.length > limit,
      };

      res.status(HttpStatusCode.Success).json(page);
    } catch (err) {
      next(err);
    }
  }
}
