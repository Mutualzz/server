import {
  applicationUserInstallsTable,
  db,
  spaceBansTable,
} from "@mutualzz/database";
import {
  type AuthorizingIntegrationOwners,
  getInstallingUserId,
} from "@mutualzz/types";
import { and, eq } from "drizzle-orm";
import { filterOutBlockersOf } from "./blocks";
import { canWriteInDm, loadOtherRecipientIds } from "./dmAccess";
import { requireChannelAccess } from "./permissions/channelAccess";

export interface InstalledApp {
  applicationId: string;
  spaceId: string | null;
  authorizingIntegrationOwners: AuthorizingIntegrationOwners;
}

export const getPermissionUserId = ({
  applicationId,
  authorizingIntegrationOwners,
}: Pick<InstalledApp, "applicationId" | "authorizingIntegrationOwners">) =>
  getInstallingUserId(authorizingIntegrationOwners) ?? applicationId;

export const isUserInstalled = async (userId: string, applicationId: string) =>
  !!(await db.query.applicationUserInstallsTable.findFirst({
    columns: { userId: true },
    where: and(
      eq(applicationUserInstallsTable.userId, BigInt(userId)),
      eq(applicationUserInstallsTable.applicationId, BigInt(applicationId)),
    ),
  }));

const isBannedFrom = async (spaceId: string | null, applicationId: string) =>
  spaceId !== null &&
  !!(await db.query.spaceBansTable.findFirst({
    columns: { userId: true },
    where: and(
      eq(spaceBansTable.spaceId, BigInt(spaceId)),
      eq(spaceBansTable.userId, BigInt(applicationId)),
    ),
  }));

export const isStillInstalled = async ({
  applicationId,
  spaceId,
  authorizingIntegrationOwners,
}: InstalledApp) => {
  const installingUserId = getInstallingUserId(authorizingIntegrationOwners);
  if (!installingUserId) return true;

  const [isInstalled, isBanned] = await Promise.all([
    isUserInstalled(installingUserId, applicationId),
    isBannedFrom(spaceId, applicationId),
  ]);
  return isInstalled && !isBanned;
};

export const canViewChannel = async (userId: string, channelId: string) => {
  try {
    await requireChannelAccess({
      channelId,
      userId,
      needed: ["ViewChannel"],
    });
    return true;
  } catch {
    return false;
  }
};

export const canUseAppIn = async (app: InstalledApp, channelId: string) =>
  (await isStillInstalled(app)) &&
  (await canViewChannel(getPermissionUserId(app), channelId));

const canEveryoneSeeReplies = async (
  applicationId: string,
  channelId: string,
  userId: string,
) => {
  const otherIds = await loadOtherRecipientIds(channelId, userId);
  const reachableIds = await filterOutBlockersOf(applicationId, otherIds);
  return reachableIds.length === otherIds.length;
};

export const canReplyPublicly = async (
  app: InstalledApp,
  channelId: string,
) => {
  const userId = getInstallingUserId(app.authorizingIntegrationOwners);
  if (!userId) return true;

  const { space, channel, permissions } = await requireChannelAccess({
    channelId,
    userId,
    needed: ["ViewChannel"],
  });
  if (!space)
    return (
      (await canWriteInDm(channel, userId)) &&
      (await canEveryoneSeeReplies(app.applicationId, channelId, userId))
    );

  return permissions.has("SendMessages") && permissions.has("UseExternalApps");
};
