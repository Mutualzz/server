import {
  editableApplicationBotFlags,
  permissionFlagsMask,
} from "@mutualzz/bitfield";
import {
  applicationBotsTable,
  applicationsTable,
  db,
  usersTable,
} from "@mutualzz/database";
import type {
  APIApplication,
  APIApplicationBotWithToken,
  APIPublicApplication,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  botUserValues,
  pickBotUsername,
  closeBotSessions,
  deleteApplicationIcon,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  fireAndForget,
  generateBotToken,
  hardDeleteUser,
  hashBotToken,
  Snowflake,
  toAPIApplicationBot,
  uploadApplicationIcon,
  userHasPendingReport,
} from "@mutualzz/util";
import {
  MAX_APPLICATIONS_PER_USER,
  validateApplicationBotCreate,
  validateApplicationBotUpdate,
  validateApplicationCreate,
  validateApplicationParams,
  validateApplicationUpdate,
} from "@mutualzz/validators";
import { desc, eq } from "drizzle-orm";
import {
  announceCommandsUpdate,
  announceUserCommandsUpdate,
  loadInstalledUserIds,
  loadBotSpaceIds,
} from "@mutualzz/util/commandUpdates";
import { isDeepStrictEqual } from "node:util";
import type { NextFunction, Request, Response } from "express";

function requireUser(req: Request) {
  if (!req.user)
    throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");
  return req.user;
}

async function findApplication(applicationId: string) {
  return execNormalized<APIApplication | null>(
    db.query.applicationsTable.findFirst({
      where: eq(applicationsTable.id, BigInt(applicationId)),
    }),
  );
}

async function loadOwnedApplication(applicationId: string, userId: string) {
  const application = await findApplication(applicationId);

  // Same 404 for "missing" and "not yours", so IDs can't be probed for owners
  if (!application || BigInt(application.ownerId) !== BigInt(userId))
    throw new HttpException(HttpStatusCode.NotFound, "Application not found");

  return application;
}

async function loadOwnedBot(applicationId: string, userId: string) {
  await loadOwnedApplication(applicationId, userId);

  const bot = await db.query.applicationBotsTable.findFirst({
    where: eq(applicationBotsTable.applicationId, BigInt(applicationId)),
  });
  if (!bot)
    throw new HttpException(
      HttpStatusCode.NotFound,
      "This application has no bot",
    );

  return bot;
}

async function updateApplication(
  applicationId: string,
  values: Partial<typeof applicationsTable.$inferInsert>,
) {
  const updated = await execNormalized<APIApplication | null>(
    db
      .update(applicationsTable)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(applicationsTable.id, BigInt(applicationId)))
      .returning()
      .then((rows) => (rows.length ? rows[0] : null)),
  );

  if (!updated)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to update application",
    );

  return updated;
}

export default class ApplicationsController {
  static async listMine(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);

      const applications = await execNormalizedMany<APIApplication>(
        db.query.applicationsTable.findMany({
          where: eq(applicationsTable.ownerId, BigInt(user.id)),
          orderBy: desc(applicationsTable.createdAt),
        }),
      );

      res.status(HttpStatusCode.Success).json(applications);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { name, description } = validateApplicationCreate.parse(req.body);

      const count = await db.$count(
        applicationsTable,
        eq(applicationsTable.ownerId, BigInt(user.id)),
      );
      if (count >= MAX_APPLICATIONS_PER_USER)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `You can have at most ${MAX_APPLICATIONS_PER_USER} applications`,
        );

      const application = await execNormalized<APIApplication | null>(
        db
          .insert(applicationsTable)
          .values({
            id: BigInt(Snowflake.generate()),
            name,
            description: description || null,
            ownerId: BigInt(user.id),
          })
          .returning()
          .then((rows) => (rows.length ? rows[0] : null)),
      );

      if (!application)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create application",
        );

      res.status(HttpStatusCode.Created).json(application);
    } catch (error) {
      next(error);
    }
  }

  static async createBot(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const { name } = validateApplicationBotCreate.parse(req.body ?? {});
      const application = await loadOwnedApplication(applicationId, user.id);

      const token = generateBotToken(applicationId);
      const botName = name ?? application.name;
      const username = await pickBotUsername(botName);

      const bot = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(applicationBotsTable)
          .values({
            applicationId: BigInt(applicationId),
            tokenHash: hashBotToken(token),
          })
          .onConflictDoNothing({ target: applicationBotsTable.applicationId })
          .returning();

        if (!created)
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "This application already has a bot",
          );

        await tx
          .insert(usersTable)
          .values(botUserValues(applicationId, botName, username));

        return created;
      });

      const response: APIApplicationBotWithToken = {
        ...toAPIApplicationBot(bot),
        token,
      };

      res.status(HttpStatusCode.Created).json(response);
    } catch (error) {
      next(error);
    }
  }

  static async resetBotToken(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      await loadOwnedApplication(applicationId, user.id);

      const token = generateBotToken(applicationId);

      const [bot] = await db
        .update(applicationBotsTable)
        .set({ tokenHash: hashBotToken(token) })
        .where(eq(applicationBotsTable.applicationId, BigInt(applicationId)))
        .returning();

      if (!bot)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "This application has no bot",
        );

      closeBotSessions(applicationId);

      const response: APIApplicationBotWithToken = {
        ...toAPIApplicationBot(bot),
        token,
      };

      res.status(HttpStatusCode.Success).json(response);
    } catch (error) {
      next(error);
    }
  }

  static async getBot(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const bot = await loadOwnedBot(applicationId, user.id);

      res.status(HttpStatusCode.Success).json(toAPIApplicationBot(bot));
    } catch (error) {
      next(error);
    }
  }

  static async updateBot(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const body = validateApplicationBotUpdate.parse(req.body);
      const bot = await loadOwnedBot(applicationId, user.id);

      const flags =
        body.flags === undefined
          ? bot.flags
          : (bot.flags & ~editableApplicationBotFlags) |
            (BigInt(body.flags) & editableApplicationBotFlags);

      const defaultPermissions =
        body.defaultPermissions === undefined
          ? bot.defaultPermissions
          : BigInt(body.defaultPermissions) & permissionFlagsMask;

      const integrationTypes = body.integrationTypes ?? bot.integrationTypes;

      const [updated] = await db
        .update(applicationBotsTable)
        .set({ flags, defaultPermissions, integrationTypes })
        .where(eq(applicationBotsTable.applicationId, BigInt(applicationId)))
        .returning();

      if (!updated)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "This application has no bot",
        );

      const response = toAPIApplicationBot(updated);
      fireAndForget(
        () =>
          emitEvent({
            event: "ApplicationBotUpdate",
            user_id: applicationId,
            data: response,
          }),
        { label: "event:ApplicationBotUpdate" },
      );
      if (!isDeepStrictEqual(updated.integrationTypes, bot.integrationTypes))
        announceUserCommandsUpdate(applicationId);

      res.status(HttpStatusCode.Success).json(response);
    } catch (error) {
      next(error);
    }
  }

  // Public: clients resolve the name/icon of whatever app ID shows up in a presence
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { applicationId } = validateApplicationParams.parse(req.params);
      const application = await findApplication(applicationId);

      if (!application)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Application not found",
        );

      const publicApplication: APIPublicApplication = {
        id: application.id,
        name: application.name,
        icon: application.icon ?? null,
      };

      res.setHeader("Cache-Control", "public, max-age=300");
      res.status(HttpStatusCode.Success).json(publicApplication);
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      await loadOwnedApplication(applicationId, user.id);
      const { name, description } = validateApplicationUpdate.parse(req.body);

      const updated = await updateApplication(applicationId, {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined
          ? { description: description || null }
          : {}),
      });

      res.status(HttpStatusCode.Success).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async putIcon(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const application = await loadOwnedApplication(applicationId, user.id);

      if (!req.file)
        throw new HttpException(HttpStatusCode.BadRequest, "Icon is required");

      const icon = await uploadApplicationIcon(
        applicationId,
        req.file,
        application.icon,
      );

      const updated = await updateApplication(applicationId, { icon });

      res.status(HttpStatusCode.Success).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async deleteIcon(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const application = await loadOwnedApplication(applicationId, user.id);

      if (application.icon)
        await deleteApplicationIcon(applicationId, application.icon);

      const updated = await updateApplication(applicationId, { icon: null });

      res.status(HttpStatusCode.Success).json(updated);
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req);
      const { applicationId } = validateApplicationParams.parse(req.params);
      const application = await loadOwnedApplication(applicationId, user.id);

      if (await userHasPendingReport(BigInt(applicationId)))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This bot has a report under review, so it can't be deleted yet",
        );

      if (application.icon)
        await deleteApplicationIcon(applicationId, application.icon);

      const [spaceIds, installedUserIds] = await Promise.all([
        loadBotSpaceIds(applicationId),
        loadInstalledUserIds(applicationId),
      ]);
      await hardDeleteUser({ userId: BigInt(applicationId) });

      await db
        .delete(applicationsTable)
        .where(eq(applicationsTable.id, BigInt(applicationId)));
      announceCommandsUpdate(applicationId, spaceIds);
      announceUserCommandsUpdate(applicationId, installedUserIds);

      res.status(HttpStatusCode.Success).json({ id: application.id });
    } catch (error) {
      next(error);
    }
  }
}
