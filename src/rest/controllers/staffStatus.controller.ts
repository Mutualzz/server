import { db, staffActionsTable } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import type { StaffActionType } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { requireDeveloper, Snowflake } from "@mutualzz/util";
import {
  validateStaffStatusIncidentBody,
  validateStaffStatusIncidentParams,
  validateStaffStatusIncidentUpdateBody,
  validateStaffStatusMaintenanceBody,
} from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

const logger = new Logger({ tag: "StaffStatus" });

const MONITOR_TIMEOUT_MS = 10_000;

const callMonitor = async <T>(
  method: "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T | null> => {
  const baseUrl = process.env.MONITOR_API_URL;
  const token = process.env.MONITOR_ADMIN_TOKEN;
  if (!baseUrl || !token)
    throw new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "The status monitor isn't set up",
    );

  let response: globalThis.Response;
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "MutualzzServer",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(MONITOR_TIMEOUT_MS),
    });
  } catch (error) {
    logger.error(`Status monitor unreachable for ${method} ${path}`, error);
    throw new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "Can't reach the status monitor",
    );
  }

  if (response.status === HttpStatusCode.NotFound)
    throw new HttpException(HttpStatusCode.NotFound, "Incident not found");

  if (!response.ok) {
    logger.error(
      `Status monitor answered ${response.status} for ${method} ${path}: ${await response.text().catch(() => "")}`,
    );
    throw new HttpException(
      HttpStatusCode.ServiceUnavailable,
      "The status monitor refused the request",
    );
  }

  if (response.status === HttpStatusCode.NoContent) return null;
  return (await response.json()) as T;
};

const recordStaffAction = (
  actorId: string,
  action: StaffActionType,
  reason: string | null,
) =>
  db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: null,
    action,
    reason,
  });

export default class StaffStatusController {
  static async startMaintenance(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const actor = requireDeveloper(req.user);
      const body = validateStaffStatusMaintenanceBody.parse(req.body);

      const window = await callMonitor("POST", "/api/maintenance", {
        minutes: body.minutes,
        reason: body.reason ?? null,
      });
      await recordStaffAction(
        actor.id,
        "status.maintenance_start",
        body.reason ?? `${body.minutes} min`,
      );

      res.status(HttpStatusCode.Created).json(window);
    } catch (err) {
      next(err);
    }
  }

  static async endMaintenance(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireDeveloper(req.user);

      const result = await callMonitor<{ ended: number }>(
        "DELETE",
        "/api/maintenance",
      );
      await recordStaffAction(actor.id, "status.maintenance_end", null);

      res.status(HttpStatusCode.Success).json(result);
    } catch (err) {
      next(err);
    }
  }

  static async createIncident(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireDeveloper(req.user);
      const body = validateStaffStatusIncidentBody.parse(req.body);

      const incident = await callMonitor("POST", "/api/incidents", {
        ...body,
        authorId: actor.id,
      });
      await recordStaffAction(actor.id, "status.incident_create", body.title);

      res.status(HttpStatusCode.Created).json(incident);
    } catch (err) {
      next(err);
    }
  }

  static async addIncidentUpdate(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const actor = requireDeveloper(req.user);
      const { incidentId } = validateStaffStatusIncidentParams.parse(
        req.params,
      );
      const body = validateStaffStatusIncidentUpdateBody.parse(req.body);

      const incident = await callMonitor(
        "POST",
        `/api/incidents/${incidentId}/updates`,
        { ...body, authorId: actor.id },
      );
      await recordStaffAction(
        actor.id,
        "status.incident_update",
        `#${incidentId} ${body.status}`,
      );

      res.status(HttpStatusCode.Created).json(incident);
    } catch (err) {
      next(err);
    }
  }

  static async deleteIncident(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireDeveloper(req.user);
      const { incidentId } = validateStaffStatusIncidentParams.parse(
        req.params,
      );

      await callMonitor("DELETE", `/api/incidents/${incidentId}`);
      await recordStaffAction(
        actor.id,
        "status.incident_delete",
        `#${incidentId}`,
      );

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }
}
