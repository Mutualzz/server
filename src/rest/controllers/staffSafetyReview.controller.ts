import { GetObjectCommand, NoSuchKey } from "@aws-sdk/client-s3";
import { db, nsfwScansTable, usersTable } from "@mutualzz/database";
import type { APISafetyReviewItem, APISafetyReviewUser } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, requireStaff, s3Client } from "@mutualzz/util";
import {
  IS_TEST_ENVIRONMENT,
  type NsfwScanRow,
} from "@mutualzz/util/nsfwScan/scans";
import {
  clearScan,
  confirmScan,
  loadScan,
  storedFileKey,
} from "@mutualzz/util/nsfwScan/review";
import {
  validateStaffSafetyReviewDecisionBody,
  validateStaffSafetyReviewParams,
  validateStaffSafetyReviewQuery,
} from "@mutualzz/validators";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import type { Readable } from "node:stream";

const loadUploaders = async (uploaderIds: bigint[]) => {
  if (uploaderIds.length === 0) return new Map<string, APISafetyReviewUser>();
  const users = await db
    .select({
      id: usersTable.id,
      username: usersTable.username,
      globalName: usersTable.globalName,
      avatar: usersTable.avatar,
    })
    .from(usersTable)
    .where(inArray(usersTable.id, [...new Set(uploaderIds)]));
  return new Map(
    users.map((user) => [
      String(user.id),
      {
        id: String(user.id),
        username: user.username,
        globalName: user.globalName,
        avatar: user.avatar,
      },
    ]),
  );
};

const serializeScans = async (
  scans: NsfwScanRow[],
): Promise<APISafetyReviewItem[]> => {
  const uploaders = await loadUploaders(scans.map((scan) => scan.uploaderId));
  return scans.map((scan) => ({
    id: String(scan.id),
    targetType: scan.targetType,
    targetId: String(scan.targetId),
    itemId: scan.itemId,
    channelId: scan.channelId ? String(scan.channelId) : null,
    spaceId: scan.spaceId ? String(scan.spaceId) : null,
    uploaderId: String(scan.uploaderId),
    uploader: uploaders.get(String(scan.uploaderId)) ?? null,
    contentType: scan.contentType,
    filename: scan.originalItem?.filename ?? null,
    status: scan.status,
    action: scan.action,
    highScore: scan.highScore,
    nsfwScore: scan.nsfwScore,
    hasFile: storedFileKey(scan) !== null,
    lastError: scan.lastError,
    reviewedById: scan.reviewedById ? String(scan.reviewedById) : null,
    reviewedAt: scan.reviewedAt?.toISOString() ?? null,
    createdAt: scan.createdAt.toISOString(),
  }));
};

export default class StaffSafetyReviewController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { status, before, limit } = validateStaffSafetyReviewQuery.parse(
        req.query,
      );

      const scans = await db
        .select()
        .from(nsfwScansTable)
        .where(
          and(
            eq(nsfwScansTable.status, status),
            eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
            before ? lt(nsfwScansTable.id, BigInt(before)) : undefined,
          ),
        )
        .orderBy(desc(nsfwScansTable.id))
        .limit(limit);

      res.status(HttpStatusCode.Success).json(await serializeScans(scans));
    } catch (error) {
      next(error);
    }
  }

  static async media(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);
      const { scanId } = validateStaffSafetyReviewParams.parse(req.params);
      const scan = await loadScan(scanId);
      const key = storedFileKey(scan);
      if (!key)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "The file was deleted",
        );

      let body: Readable;
      try {
        const object = await s3Client.send(
          new GetObjectCommand({ Bucket: bucketName, Key: key }),
        );
        if (!object.Body) throw new NoSuchKey({ message: key, $metadata: {} });
        body = object.Body as Readable;
      } catch (error) {
        if (error instanceof NoSuchKey)
          throw new HttpException(
            HttpStatusCode.NotFound,
            "The file was deleted",
          );
        throw error;
      }

      res.setHeader("Content-Type", scan.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", "inline");
      body.on("error", next);
      body.pipe(res);
    } catch (error) {
      next(error);
    }
  }

  static async clear(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { scanId } = validateStaffSafetyReviewParams.parse(req.params);
      const { reason } = validateStaffSafetyReviewDecisionBody.parse(
        req.body ?? {},
      );
      await clearScan(await loadScan(scanId), actor.id, reason);
      const [updated] = await serializeScans([await loadScan(scanId)]);
      res.status(HttpStatusCode.Success).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async confirm(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { scanId } = validateStaffSafetyReviewParams.parse(req.params);
      const { reason } = validateStaffSafetyReviewDecisionBody.parse(
        req.body ?? {},
      );
      await confirmScan(await loadScan(scanId), actor.id, reason);
      const [updated] = await serializeScans([await loadScan(scanId)]);
      res.status(HttpStatusCode.Success).json(updated);
    } catch (error) {
      next(error);
    }
  }
}
