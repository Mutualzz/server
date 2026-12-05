import { changelogsTable, db, userSettingsTable } from "@mutualzz/database";
import type {
  APIChangelog,
  APIUnseenChangelog,
  ChangelogPlatform,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { changelogVersionFor, semverGte, toApiChangelog } from "@mutualzz/util";
import {
  validateChangelogListQuery,
  validateChangelogParams,
  validateChangelogUnseenQuery,
} from "@mutualzz/validators";
import { and, desc, eq, gt, isNotNull, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const platformColumns = {
  desktop: changelogsTable.desktopVersion,
  desktopRust: changelogsTable.desktopRustVersion,
  mobile: changelogsTable.mobileVersion,
} satisfies Record<ChangelogPlatform, unknown>;

const isReleasedFor = (
  row: typeof changelogsTable.$inferSelect,
  platform: ChangelogPlatform,
  version: string,
) => {
  const target = changelogVersionFor(row, platform);
  return !!target && semverGte(version, target);
};

export default class ChangelogsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { platform, version, before, limit } =
        validateChangelogListQuery.parse(req.query);

      const released: APIChangelog[] = [];
      let cursor = before ? BigInt(before) : null;
      const batchSize = limit * 2;

      while (released.length < limit) {
        const conditions = [isNotNull(platformColumns[platform])];
        if (cursor != null) conditions.push(lt(changelogsTable.id, cursor));

        const rows = await db
          .select()
          .from(changelogsTable)
          .where(and(...conditions))
          .orderBy(desc(changelogsTable.id))
          .limit(batchSize);

        for (const row of rows) {
          if (released.length === limit) break;
          if (isReleasedFor(row, platform, version))
            released.push(toApiChangelog(row));
        }

        if (rows.length < batchSize) break;
        cursor = rows[rows.length - 1].id;
      }

      res.status(HttpStatusCode.Success).json(released);
    } catch (err) {
      next(err);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { changelogId } = validateChangelogParams.parse(req.params);

      const changelog = await db.query.changelogsTable.findFirst({
        where: eq(changelogsTable.id, BigInt(changelogId)),
      });

      if (!changelog)
        throw new HttpException(HttpStatusCode.NotFound, "Changelog not found");

      res.status(HttpStatusCode.Success).json(toApiChangelog(changelog));
    } catch (err) {
      next(err);
    }
  }

  static async unseen(req: Request, res: Response, next: NextFunction) {
    try {
      const user = req.user;
      if (!user)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      const { platform, version } = validateChangelogUnseenQuery.parse(
        req.query,
      );

      const settings = await db.query.userSettingsTable.findFirst({
        where: eq(userSettingsTable.userId, BigInt(user.id)),
        columns: { lastSeenChangelogId: true },
      });

      const lastSeenId = settings?.lastSeenChangelogId ?? null;

      const conditions = [isNotNull(platformColumns[platform])];
      if (lastSeenId != null)
        conditions.push(gt(changelogsTable.id, lastSeenId));

      const candidates = await db
        .select()
        .from(changelogsTable)
        .where(and(...conditions))
        .orderBy(desc(changelogsTable.id))
        .limit(100);

      const eligible = candidates.filter((row) =>
        isReleasedFor(row, platform, version),
      );
      const [newest] = eligible;

      const unseen: APIUnseenChangelog | null = newest
        ? { ...toApiChangelog(newest), missedCount: eligible.length - 1 }
        : null;

      res.status(HttpStatusCode.Success).json(unseen);
    } catch (err) {
      next(err);
    }
  }

  static async ack(req: Request, res: Response, next: NextFunction) {
    try {
      const user = req.user;
      if (!user)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      const { changelogId } = validateChangelogParams.parse(req.params);

      const changelog = await db.query.changelogsTable.findFirst({
        where: eq(changelogsTable.id, BigInt(changelogId)),
      });

      if (!changelog)
        throw new HttpException(HttpStatusCode.NotFound, "Changelog not found");

      const settings = await db.query.userSettingsTable.findFirst({
        where: eq(userSettingsTable.userId, BigInt(user.id)),
        columns: { lastSeenChangelogId: true },
      });

      const current = settings?.lastSeenChangelogId ?? null;
      if (current == null || BigInt(changelogId) > current) {
        await db
          .insert(userSettingsTable)
          .values({
            userId: BigInt(user.id),
            lastSeenChangelogId: BigInt(changelogId),
          })
          .onConflictDoUpdate({
            target: userSettingsTable.userId,
            set: {
              lastSeenChangelogId: BigInt(changelogId),
            },
          });
      }

      res.status(HttpStatusCode.NoContent).send();
    } catch (err) {
      next(err);
    }
  }
}
