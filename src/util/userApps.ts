import {
  applicationBotsTable,
  applicationsTable,
  applicationUserInstallsTable,
  db,
} from "@mutualzz/database";
import {
  type APIUserApp,
  ApplicationIntegrationType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { MAX_USER_APPS } from "@mutualzz/validators";
import { and, desc, eq, sql } from "drizzle-orm";
import { loadInstallableBot } from "./bots";
import { announceUserCommandsUpdate } from "./commandUpdates";
import { getUser } from "./Helpers";

const isInstall = (userId: string, applicationId: string) =>
  and(
    eq(applicationUserInstallsTable.userId, BigInt(userId)),
    eq(applicationUserInstallsTable.applicationId, BigInt(applicationId)),
  );

export const listUserApps = async (userId: string): Promise<APIUserApp[]> => {
  const installs = await db
    .select({
      id: applicationsTable.id,
      name: applicationsTable.name,
      icon: applicationsTable.icon,
      createdAt: applicationUserInstallsTable.createdAt,
    })
    .from(applicationUserInstallsTable)
    .innerJoin(
      applicationsTable,
      eq(applicationsTable.id, applicationUserInstallsTable.applicationId),
    )
    .where(eq(applicationUserInstallsTable.userId, BigInt(userId)))
    .orderBy(desc(applicationUserInstallsTable.createdAt));

  const apps = await Promise.all(
    installs.map(async ({ id, name, icon, createdAt }) => {
      const bot = await getUser(id.toString());
      return (
        bot && {
          application: { id: id.toString(), name, icon },
          bot,
          createdAt,
        }
      );
    }),
  );
  return apps.filter((app) => app !== null);
};

export const addUserApp = async (
  userId: string,
  applicationId: string,
): Promise<{ app: APIUserApp; isNew: boolean }> => {
  const { bot, botUser } = await loadInstallableBot(applicationId, userId);
  if (!bot.integrationTypes.includes(ApplicationIntegrationType.UserInstall))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This app doesn't support user installs",
    );

  const { install, isNew } = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`userApps:${userId}`}, 0))`,
    );
    const [lockedBot] = await tx
      .select({ userLimit: applicationBotsTable.userLimit })
      .from(applicationBotsTable)
      .where(eq(applicationBotsTable.applicationId, BigInt(applicationId)))
      .for("update");
    if (!lockedBot)
      throw new HttpException(HttpStatusCode.NotFound, "Bot not found");

    const [existing] = await tx
      .select()
      .from(applicationUserInstallsTable)
      .where(isInstall(userId, applicationId));
    if (existing) return { install: existing, isNew: false };

    const appCount = await tx.$count(
      applicationUserInstallsTable,
      eq(applicationUserInstallsTable.userId, BigInt(userId)),
    );
    if (appCount >= MAX_USER_APPS)
      throw new HttpException(
        HttpStatusCode.BadRequest,
        `You can add up to ${MAX_USER_APPS} apps`,
      );

    const installCount = await tx.$count(
      applicationUserInstallsTable,
      eq(applicationUserInstallsTable.applicationId, BigInt(applicationId)),
    );
    if (installCount >= lockedBot.userLimit)
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "This app can't be added by more users right now",
      );

    const [created] = await tx
      .insert(applicationUserInstallsTable)
      .values({ userId: BigInt(userId), applicationId: BigInt(applicationId) })
      .returning();
    if (!created)
      throw new HttpException(
        HttpStatusCode.InternalServerError,
        "Failed to add the app",
      );

    return { install: created, isNew: true };
  });

  if (isNew) announceUserCommandsUpdate(applicationId, [userId]);

  return {
    app: {
      application: {
        id: applicationId,
        name: bot.application.name,
        icon: bot.application.icon,
      },
      bot: botUser,
      createdAt: install.createdAt,
    },
    isNew,
  };
};

export const removeUserApp = async (userId: string, applicationId: string) => {
  const [removed] = await db
    .delete(applicationUserInstallsTable)
    .where(isInstall(userId, applicationId))
    .returning();
  if (!removed)
    throw new HttpException(
      HttpStatusCode.NotFound,
      "You haven't added this app",
    );

  announceUserCommandsUpdate(applicationId, [userId]);
};
