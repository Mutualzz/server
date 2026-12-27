import {
  db,
  spaceEventInterestsTable,
  spaceEventsTable,
} from "@mutualzz/database";
import type { PermissionFlag } from "@mutualzz/bitfield";
import {
  type APISpaceEventRecurrence,
  HttpException,
  HttpStatusCode,
  SPACE_EVENT_LIMIT,
  SpaceEventEntityType,
  SpaceEventStatus,
} from "@mutualzz/types";
import { getSpaceHydrated, Snowflake } from "@mutualzz/util";
import { requireChannelPermissions } from "@mutualzz/util/permissions/channel";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import {
  auditReason,
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog.ts";
import {
  isValidTimezone,
  recurrenceMatchesStart,
} from "@mutualzz/util/spaceEventRecurrence.ts";
import {
  assertSpaceMember,
  assertVoiceEventChannel,
  cancelSpaceEvent,
  countLiveSpaceEvents,
  emitSpaceEventDelete,
  emitSpaceEventUpsert,
  emitSpaceEventUser,
  endSpaceEvent,
  findSpaceEvent,
  findVisibleSpaceEvent,
  forUser,
  listInterestedUsers,
  listSpaceEvents,
  serializeWithCount,
  type SpaceEventRow,
  startSpaceEvent,
} from "@mutualzz/util/spaceEvents.ts";
import {
  deleteSpaceImage,
  storeSpaceImage,
} from "@mutualzz/util/spaceImages.ts";
import {
  createSpaceEventSchema,
  imageFileValidator,
  patchSpaceEventSchema,
  spaceEventInterestedQuerySchema,
  spaceEventShapeIssue,
  zJsonString,
} from "@mutualzz/validators";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { enforceAutoMod } from "@mutualzz/util/automod/enforce.ts";

const validateSpaceParams = z.object({ spaceId: z.string() });

const validateEventParams = z.object({
  spaceId: z.string(),
  eventId: z.string().regex(/^\d+$/),
});

const AUDIT_KEYS = [
  "name",
  "description",
  "startsAt",
  "endsAt",
  "entityType",
  "channelId",
  "location",
  "image",
  "status",
  "recurrence",
] as const;

const LIVE_LOCKED_FIELDS = [
  "startsAt",
  "entityType",
  "channelId",
  "recurrence",
] as const;

const auditSnapshot = (row: SpaceEventRow) => ({
  name: row.name,
  description: row.description,
  startsAt: row.startsAt,
  endsAt: row.endsAt,
  entityType: row.entityType,
  channelId: row.channelId,
  location: row.location,
  image: row.image,
  status: row.status,
  recurrence: row.recurrence ? JSON.stringify(row.recurrence) : null,
});

const bodyOf = (req: Request) =>
  typeof req.body?.payload === "string"
    ? zJsonString.parse(req.body.payload)
    : req.body;

const hasFlag = (
  permissions: { has: (flag: PermissionFlag) => boolean },
  flag: PermissionFlag,
) => permissions.has("Administrator") || permissions.has(flag);

const permissionsFor = async (
  spaceId: string,
  userId: string,
  channelId: string | null,
) => {
  if (!channelId)
    return (await requireSpacePermissions({ spaceId, userId, needed: [] }))
      .permissions;

  const { channel, permissions } = await requireChannelPermissions({
    channelId,
    userId,
    needed: ["ViewChannel"],
  });
  if (String(channel.spaceId) !== spaceId)
    throw new HttpException(HttpStatusCode.NotFound, "Event not found");
  return permissions;
};

const assertCanPlace = async (
  spaceId: string,
  userId: string,
  entityType: SpaceEventEntityType,
  channelId: string | null,
) => {
  if (entityType === SpaceEventEntityType.Voice && channelId) {
    const space = await getSpaceHydrated(spaceId);
    if (!space)
      throw new HttpException(HttpStatusCode.NotFound, "Space not found");
    assertVoiceEventChannel(space, channelId);
  }

  const permissions = await permissionsFor(spaceId, userId, channelId);
  if (
    !hasFlag(permissions, "CreateEvents") &&
    !hasFlag(permissions, "ManageEvents")
  )
    throw new HttpException(HttpStatusCode.Forbidden, "Missing permission");
  if (channelId && !hasFlag(permissions, "Connect"))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You need to be able to connect to the voice channel",
    );
};

const assertCanManage = async (row: SpaceEventRow, userId: string) => {
  const permissions = await permissionsFor(
    row.spaceId.toString(),
    userId,
    row.channelId?.toString() ?? null,
  );
  if (hasFlag(permissions, "ManageEvents")) return;
  if (
    hasFlag(permissions, "CreateEvents") &&
    row.creatorId?.toString() === userId
  )
    return;
  throw new HttpException(HttpStatusCode.Forbidden, "Missing permission");
};

const assertFutureStart = (startsAt: Date) => {
  if (startsAt.getTime() <= Date.now())
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "The event has to start in the future",
    );
};

const assertRecurrence = (
  recurrence: APISpaceEventRecurrence | null,
  startsAt: Date,
) => {
  if (!recurrence) return;
  if (!isValidTimezone(recurrence.timezone))
    throw new HttpException(HttpStatusCode.BadRequest, "Invalid time zone");
  if (!recurrenceMatchesStart(recurrence, startsAt))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "The start date doesn't match how the event repeats",
    );
};

const eventText = (...parts: (string | null | undefined)[]) =>
  parts.filter((part): part is string => !!part).join("\n");

const coverFile = (req: Request) =>
  imageFileValidator.optional().parse(req.file ?? undefined);

export default class SpaceEventsController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      await assertSpaceMember(spaceId, user.id);

      res
        .status(HttpStatusCode.Success)
        .json(await listSpaceEvents(spaceId, user.id));
    } catch (err) {
      next(err);
    }
  }

  static async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);
      await assertSpaceMember(spaceId, user.id);
      const row = await findVisibleSpaceEvent(spaceId, eventId, user.id);

      const [event] = await forUser([row], user.id);
      res.status(HttpStatusCode.Success).json(event);
    } catch (err) {
      next(err);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = createSpaceEventSchema.parse(bodyOf(req));
      const cover = coverFile(req);

      const startsAt = new Date(body.startsAt);
      assertFutureStart(startsAt);
      assertRecurrence(body.recurrence, startsAt);
      await assertCanPlace(spaceId, user.id, body.entityType, body.channelId);
      await enforceAutoMod({
        spaceId,
        author: user,
        source: "event",
        content: eventText(body.name, body.description, body.location),
        channelId: body.channelId,
      });

      if ((await countLiveSpaceEvents(spaceId)) >= SPACE_EVENT_LIMIT)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `A space can have up to ${SPACE_EVENT_LIMIT} upcoming events`,
        );

      const image = cover
        ? await storeSpaceImage("eventCover", spaceId, cover)
        : null;

      const [row] = await db
        .insert(spaceEventsTable)
        .values({
          id: BigInt(Snowflake.generate()),
          spaceId: BigInt(spaceId),
          creatorId: BigInt(user.id),
          name: body.name,
          description: body.description,
          startsAt,
          endsAt: body.endsAt ? new Date(body.endsAt) : null,
          entityType: body.entityType,
          channelId: body.channelId ? BigInt(body.channelId) : null,
          location: body.location,
          image,
          status: SpaceEventStatus.Scheduled,
          recurrence: body.recurrence,
        })
        .returning();

      await emitSpaceEventUpsert(
        "SpaceEventCreate",
        await serializeWithCount(row),
      );

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "event.create",
        targetId: row.id,
        metadata: { name: row.name },
        changes: createdAuditChanges(auditSnapshot(row), AUDIT_KEYS),
        reason: auditReason(req),
      });

      const [event] = await forUser([row], user.id);
      res.status(HttpStatusCode.Created).json(event);
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);
      const body = patchSpaceEventSchema.parse(bodyOf(req));
      const cover = coverFile(req);

      const row = await findSpaceEvent(spaceId, eventId);
      await assertCanManage(row, user.id);

      const isLive = row.status === SpaceEventStatus.Active;
      if (
        isLive &&
        LIVE_LOCKED_FIELDS.some((field) => body[field] !== undefined)
      )
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This can't be changed while the event is live",
        );

      const merged = {
        entityType: body.entityType ?? (row.entityType as SpaceEventEntityType),
        channelId:
          body.channelId !== undefined
            ? body.channelId
            : (row.channelId?.toString() ?? null),
        location: body.location !== undefined ? body.location : row.location,
        startsAt: body.startsAt ? new Date(body.startsAt) : row.startsAt,
        endsAt:
          body.endsAt !== undefined
            ? body.endsAt
              ? new Date(body.endsAt)
              : null
            : row.endsAt,
        recurrence:
          body.recurrence !== undefined ? body.recurrence : row.recurrence,
      };
      if (merged.entityType === SpaceEventEntityType.External)
        merged.channelId = body.channelId ?? null;
      if (merged.entityType === SpaceEventEntityType.Voice)
        merged.location = body.location ?? null;

      const shapeIssue = spaceEventShapeIssue(merged);
      if (shapeIssue)
        throw new HttpException(HttpStatusCode.BadRequest, shapeIssue);

      if (body.startsAt) assertFutureStart(merged.startsAt);
      if (body.startsAt || body.recurrence !== undefined)
        assertRecurrence(merged.recurrence ?? null, merged.startsAt);

      if (
        body.name !== undefined ||
        body.description !== undefined ||
        body.location !== undefined
      )
        await enforceAutoMod({
          spaceId,
          author: user,
          source: "event",
          content: eventText(
            body.name ?? row.name,
            body.description !== undefined ? body.description : row.description,
            merged.location,
          ),
          channelId: merged.channelId,
        });

      const previousChannelId = row.channelId?.toString() ?? null;
      const movesChannel = merged.channelId !== previousChannelId;
      if (movesChannel || merged.entityType !== row.entityType)
        await assertCanPlace(
          spaceId,
          user.id,
          merged.entityType,
          merged.channelId,
        );

      const hasFieldEdits =
        Object.entries(body).some(
          ([key, value]) => key !== "status" && value !== undefined,
        ) || !!cover;

      let current = row;
      if (hasFieldEdits) {
        const image = cover
          ? await storeSpaceImage("eventCover", spaceId, cover)
          : body.image === null
            ? null
            : row.image;

        const [updated] = await db
          .update(spaceEventsTable)
          .set({
            name: body.name ?? row.name,
            description:
              body.description !== undefined
                ? body.description
                : row.description,
            startsAt: merged.startsAt,
            endsAt: merged.endsAt,
            entityType: merged.entityType,
            channelId: merged.channelId ? BigInt(merged.channelId) : null,
            location: merged.location,
            image,
            recurrence: merged.recurrence ?? null,
          })
          .where(
            and(
              eq(spaceEventsTable.id, row.id),
              eq(spaceEventsTable.status, row.status),
            ),
          )
          .returning();

        if (!updated) {
          if (cover && image)
            void deleteSpaceImage("eventCover", spaceId, image);
          throw new HttpException(
            HttpStatusCode.Conflict,
            "The event changed while you were editing it",
          );
        }

        if (row.image && row.image !== image)
          void deleteSpaceImage("eventCover", spaceId, row.image);

        if (movesChannel && previousChannelId)
          await emitSpaceEventDelete(spaceId, eventId);
        await emitSpaceEventUpsert(
          "SpaceEventUpdate",
          await serializeWithCount(updated),
        );
        current = updated;
      }

      if (body.status !== undefined && body.status !== current.status) {
        const transitioned =
          current.status === SpaceEventStatus.Scheduled &&
          body.status === SpaceEventStatus.Active
            ? await startSpaceEvent(current)
            : current.status === SpaceEventStatus.Active &&
                body.status === SpaceEventStatus.Completed
              ? await endSpaceEvent(current)
              : current.status === SpaceEventStatus.Scheduled &&
                  body.status === SpaceEventStatus.Canceled
                ? await cancelSpaceEvent(current, false)
                : undefined;

        if (transitioned === undefined)
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "The event can't move to that status",
          );
        if (!transitioned)
          throw new HttpException(
            HttpStatusCode.Conflict,
            "The event changed while you were editing it",
          );
        current = transitioned;
      }

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "event.update",
        targetId: row.id,
        metadata: { name: current.name },
        changes: diffAuditChanges(
          auditSnapshot(row),
          auditSnapshot(current),
          AUDIT_KEYS,
        ),
        reason: auditReason(req),
      });

      const [event] = await forUser([current], user.id);
      res.status(HttpStatusCode.Success).json(event);
    } catch (err) {
      next(err);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);

      const row = await findSpaceEvent(spaceId, eventId);
      await assertCanManage(row, user.id);

      const [deleted] = await db
        .delete(spaceEventsTable)
        .where(eq(spaceEventsTable.id, row.id))
        .returning();
      if (!deleted)
        throw new HttpException(HttpStatusCode.NotFound, "Event not found");

      if (deleted.image)
        void deleteSpaceImage("eventCover", spaceId, deleted.image);
      await emitSpaceEventDelete(spaceId, eventId);

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "event.delete",
        targetId: row.id,
        metadata: { name: deleted.name },
        changes: deletedAuditChanges(auditSnapshot(deleted), AUDIT_KEYS),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }

  static async addInterest(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);
      await assertSpaceMember(spaceId, user.id);
      const row = await findVisibleSpaceEvent(spaceId, eventId, user.id);

      const [inserted] = await db
        .insert(spaceEventInterestsTable)
        .values({ eventId: row.id, userId: BigInt(user.id) })
        .onConflictDoNothing()
        .returning();
      if (inserted) await emitSpaceEventUser("SpaceEventUserAdd", row, user.id);

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }

  static async removeInterest(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);
      await assertSpaceMember(spaceId, user.id);
      const row = await findSpaceEvent(spaceId, eventId);

      const [removed] = await db
        .delete(spaceEventInterestsTable)
        .where(
          and(
            eq(spaceEventInterestsTable.eventId, row.id),
            eq(spaceEventInterestsTable.userId, BigInt(user.id)),
          ),
        )
        .returning();
      if (removed)
        await emitSpaceEventUser("SpaceEventUserRemove", row, user.id);

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }

  static async getInterested(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, eventId } = validateEventParams.parse(req.params);
      const { after, limit } = spaceEventInterestedQuerySchema.parse(req.query);
      await assertSpaceMember(spaceId, user.id);
      const row = await findVisibleSpaceEvent(spaceId, eventId, user.id);

      res
        .status(HttpStatusCode.Success)
        .json(await listInterestedUsers(row.id, after, limit));
    } catch (err) {
      next(err);
    }
  }
}
