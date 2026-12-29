import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  applicationBotsTable,
  db,
  rolesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
} from "@mutualzz/database";
import {
  type APISpaceMember,
  type APIUser,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { and, eq, gt, sql } from "drizzle-orm";
import { announceCommandsUpdate } from "./commandUpdates";
import { execNormalized } from "./dbHelpers";
import { fireAndForget } from "./fireAndForget";
import { loadSpacesForUser } from "./Helpers";
import { emitEvent } from "./RabbitMQ";
import { Snowflake } from "./Snowflake";

const clearSpaceCaches = (spaceId: string, userId: string) =>
  Promise.all([
    deleteCache("spaceMember", `${spaceId}:${userId}`),
    invalidateCache("spaceMembers", spaceId),
    invalidateCache("memberRoles", spaceId),
    invalidateCache("everyoneRole", spaceId),
    invalidateCache("spaceHydrated", spaceId),
  ]);

export const addBotToSpace = async (
  spaceId: string,
  botUser: APIUser,
  permissions: bigint,
) => {
  const botId = BigInt(botUser.id);

  const { member, role, shiftedRoles } = await db.transaction(async (tx) => {
    const [bot] = await tx
      .select({ spaceLimit: applicationBotsTable.spaceLimit })
      .from(applicationBotsTable)
      .where(eq(applicationBotsTable.applicationId, botId))
      .for("update");

    const spaceCount = await tx.$count(
      spaceMembersTable,
      eq(spaceMembersTable.userId, botId),
    );
    if (!bot || spaceCount >= bot.spaceLimit)
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "This bot can't join more spaces right now",
      );

    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${spaceId}, 1))`,
    );

    const member = await execNormalized<APISpaceMember | null>(
      tx
        .insert(spaceMembersTable)
        .values({
          spaceId: BigInt(spaceId),
          userId: botId,
          joinedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning()
        .then((rows) => rows[0] ?? null),
    );
    if (!member)
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "This bot is already in this space",
      );

    const shiftedRoles = await tx
      .update(rolesTable)
      .set({ position: sql`${rolesTable.position} + 1` })
      .where(
        and(
          eq(rolesTable.spaceId, BigInt(spaceId)),
          gt(rolesTable.position, 0),
        ),
      )
      .returning();

    const [role] = await tx
      .insert(rolesTable)
      .values({
        id: BigInt(Snowflake.generate()),
        spaceId: BigInt(spaceId),
        name: botUser.globalName ?? botUser.username,
        position: 1,
        allow: permissions,
        botUserId: botId,
      })
      .returning();
    if (!role)
      throw new HttpException(
        HttpStatusCode.InternalServerError,
        "Failed to create the bot's role",
      );

    await tx.insert(spaceMemberRolesTable).values(
      [BigInt(spaceId), role.id].map((roleId) => ({
        spaceId: BigInt(spaceId),
        userId: botId,
        roleId,
      })),
    );

    return { member, role, shiftedRoles };
  });

  await clearSpaceCaches(spaceId, botUser.id);

  fireAndForget(
    async () => {
      const emitToSpace = (
        event: Parameters<typeof emitEvent>[0]["event"],
        data: unknown,
      ) => emitEvent({ event, space_id: spaceId, data });

      await emitToSpace("RoleCreate", role);
      for (const shiftedRole of shiftedRoles)
        await emitToSpace("RoleUpdate", shiftedRole);
      await emitToSpace("SpaceMemberAdd", member);
      await emitToSpace("SpaceMemberRoleAdd", {
        spaceId,
        userId: botUser.id,
        roleId: role.id,
      });

      const [space] = await loadSpacesForUser(botUser.id, spaceId);
      if (space)
        await emitEvent({
          event: "SpaceCreate",
          user_id: botUser.id,
          data: space,
        });
    },
    { label: "event:botAdded", meta: { spaceId } },
  );
  announceCommandsUpdate(botUser.id, [spaceId]);

  return { member, role };
};

export const removeBotRole = async (spaceId: string, userId: string) => {
  const [role] = await db
    .delete(rolesTable)
    .where(
      and(
        eq(rolesTable.spaceId, BigInt(spaceId)),
        eq(rolesTable.botUserId, BigInt(userId)),
      ),
    )
    .returning({ id: rolesTable.id });
  if (!role) return false;

  await clearSpaceCaches(spaceId, userId);

  fireAndForget(
    () =>
      emitEvent({
        event: "RoleDelete",
        space_id: spaceId,
        data: { id: role.id, spaceId },
      }),
    { label: "event:RoleDelete (bot)" },
  );
  return true;
};
