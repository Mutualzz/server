import {
  applicationUserInstallsTable,
  db,
  spaceMembersTable,
} from "@mutualzz/database";
import type {
  GatewaySpaceCommandsUpdatePayload,
  GatewayUserCommandsUpdatePayload,
} from "@mutualzz/types";
import { eq } from "drizzle-orm";
import { fireAndForget } from "./fireAndForget";
import { emitEvent } from "./RabbitMQ";

const EMIT_BATCH_SIZE = 50;

export const loadBotSpaceIds = async (applicationId: string) => {
  const memberships = await db
    .select({ spaceId: spaceMembersTable.spaceId })
    .from(spaceMembersTable)
    .where(eq(spaceMembersTable.userId, BigInt(applicationId)));
  return memberships.map(({ spaceId }) => String(spaceId));
};

const announce = async (applicationId: string, spaceIds: string[]) => {
  for (let i = 0; i < spaceIds.length; i += EMIT_BATCH_SIZE)
    await Promise.all(
      spaceIds.slice(i, i + EMIT_BATCH_SIZE).map((spaceId) => {
        const data: GatewaySpaceCommandsUpdatePayload = {
          spaceId,
          applicationId,
        };
        return emitEvent({
          event: "SpaceCommandsUpdate",
          space_id: spaceId,
          data,
        });
      }),
    );
};

export const announceCommandsUpdate = (
  applicationId: string,
  spaceIds?: string[],
) =>
  fireAndForget(
    async () =>
      announce(
        applicationId,
        spaceIds ?? (await loadBotSpaceIds(applicationId)),
      ),
    { label: "event:SpaceCommandsUpdate", meta: { applicationId } },
  );

export const loadInstalledUserIds = async (applicationId: string) => {
  const installs = await db
    .select({ userId: applicationUserInstallsTable.userId })
    .from(applicationUserInstallsTable)
    .where(
      eq(applicationUserInstallsTable.applicationId, BigInt(applicationId)),
    );
  return installs.map(({ userId }) => String(userId));
};

const announceToUsers = async (applicationId: string, userIds: string[]) => {
  const data: GatewayUserCommandsUpdatePayload = { applicationId };
  for (let i = 0; i < userIds.length; i += EMIT_BATCH_SIZE)
    await Promise.all(
      userIds
        .slice(i, i + EMIT_BATCH_SIZE)
        .map((userId) =>
          emitEvent({ event: "UserCommandsUpdate", user_id: userId, data }),
        ),
    );
};

export const announceUserCommandsUpdate = (
  applicationId: string,
  userIds?: string[],
) =>
  fireAndForget(
    async () =>
      announceToUsers(
        applicationId,
        userIds ?? (await loadInstalledUserIds(applicationId)),
      ),
    { label: "event:UserCommandsUpdate", meta: { applicationId } },
  );
