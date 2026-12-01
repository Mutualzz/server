import {
  channelMemberOverwritesTable,
  channelRoleOverwritesTable,
  db,
  rolesTable,
} from "@mutualzz/database";
import type { APIChannelPermissionOverwrite, APISpace } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  getChannel,
  getMember,
  requireChannelPermissions,
} from "@mutualzz/util";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  assertHierarchyCanAffectRole,
  assertNoPermissionEscalation,
  getActorTopRolePosition,
} from "@mutualzz/rest/util";
import { permissionFlags } from "@mutualzz/bitfield";
import { VoiceRemote } from "@mutualzz/gateway";

const validateOverwriteParams = z.object({
  channelId: z.string("Invalid Channel ID"),
  targetId: z.string("Invalid Target ID"),
});

const validateOverwriteBody = z.object({
  allow: z.union([z.string(), z.bigint()]).optional(),
  deny: z.union([z.string(), z.bigint()]).optional(),
});

interface OverwriteChange {
  space: APISpace;
  channelId: string;
  actorId: string;
  actorBits: bigint;
  targetId: string;
  type: "role" | "member";
  allow: bigint;
  deny: bigint;
  requireMembership: boolean;
}

async function getExistingOverwrite(
  channelId: string,
  targetId: string,
  type: "role" | "member",
) {
  const rows =
    type === "role"
      ? await db
          .select({
            allow: channelRoleOverwritesTable.allow,
            deny: channelRoleOverwritesTable.deny,
          })
          .from(channelRoleOverwritesTable)
          .where(
            and(
              eq(channelRoleOverwritesTable.channelId, BigInt(channelId)),
              eq(channelRoleOverwritesTable.roleId, BigInt(targetId)),
            ),
          )
      : await db
          .select({
            allow: channelMemberOverwritesTable.allow,
            deny: channelMemberOverwritesTable.deny,
          })
          .from(channelMemberOverwritesTable)
          .where(
            and(
              eq(channelMemberOverwritesTable.channelId, BigInt(channelId)),
              eq(channelMemberOverwritesTable.userId, BigInt(targetId)),
            ),
          );

  return rows.length ? rows[0] : { allow: 0n, deny: 0n };
}

async function assertCanChangeOverwrite(change: OverwriteChange) {
  const { space, channelId, actorId, actorBits, targetId, type } = change;

  const actorIsOwner = BigInt(actorId) === BigInt(space.ownerId);
  const actorIsAdmin =
    (actorBits & permissionFlags.Administrator) ===
    permissionFlags.Administrator;
  const bypassesHierarchy = actorIsOwner || actorIsAdmin;

  if (type === "role") {
    const role = await db.query.rolesTable.findFirst({
      columns: { id: true, position: true },
      where: and(
        eq(rolesTable.id, BigInt(targetId)),
        eq(rolesTable.spaceId, BigInt(space.id)),
      ),
    });

    if (!role)
      throw new HttpException(HttpStatusCode.NotFound, "Role not found");

    const isEveryone = role.id === BigInt(space.id);
    if (!bypassesHierarchy && !isEveryone)
      assertHierarchyCanAffectRole(
        actorIsOwner,
        actorIsAdmin,
        await getActorTopRolePosition(space.id, actorId),
        role.position,
      );
  } else {
    if (
      change.requireMembership &&
      !(await getMember(space.id, targetId, true))
    )
      throw new HttpException(HttpStatusCode.NotFound, "Member not found");

    if (!bypassesHierarchy) {
      if (BigInt(targetId) === BigInt(space.ownerId))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Role hierarchy prevents this action",
        );

      const [actorTopPosition, targetTopPosition] = await Promise.all([
        getActorTopRolePosition(space.id, actorId),
        getActorTopRolePosition(space.id, targetId),
      ]);
      assertHierarchyCanAffectRole(
        actorIsOwner,
        actorIsAdmin,
        actorTopPosition,
        targetTopPosition,
      );
    }
  }

  const existing = await getExistingOverwrite(channelId, targetId, type);
  const changedBits =
    (existing.allow ^ change.allow) | (existing.deny ^ change.deny);

  assertNoPermissionEscalation(
    actorIsOwner,
    actorIsAdmin,
    actorBits,
    changedBits,
  );
}

export default class ChannelPermissionOverwritesController {
  static async add(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId, targetId } = validateOverwriteParams.parse(req.params);

      const { type } = z
        .object({ type: z.enum(["role", "member"]).default("role") })
        .parse(req.query);

      const { allow, deny } = validateOverwriteBody.parse(req.body);

      const channel = await getChannel(channelId);
      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (!channel.spaceId)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Permission overwrites can only be set on space channels",
        );

      const { space, permissions } = await requireChannelPermissions({
        channelId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const allowBits = BigInt(allow ?? 0);
      const denyBits = BigInt(deny ?? 0);

      await assertCanChangeOverwrite({
        space,
        channelId,
        actorId: user.id,
        actorBits: permissions.bits,
        targetId,
        type,
        allow: allowBits,
        deny: denyBits,
        requireMembership: true,
      });

      if (type === "role") {
        const table = channelRoleOverwritesTable;
        const where = and(
          eq(table.channelId, BigInt(channelId)),
          eq(table.roleId, BigInt(targetId)),
        );

        const updated =
          await execNormalized<APIChannelPermissionOverwrite | null>(
            db
              .update(table)
              .set({ allow: allowBits, deny: denyBits, updatedAt: new Date() })
              .where(where)
              .returning()
              .then((rows) => rows[0] ?? null),
          );

        if (!updated) {
          await execNormalized<APIChannelPermissionOverwrite | null>(
            db
              .insert(table)
              .values({
                channelId: BigInt(channelId),
                spaceId: BigInt(channel.spaceId),
                roleId: BigInt(targetId),
                allow: allowBits,
                deny: denyBits,
              })
              .returning()
              .then((rows) => rows[0] ?? null),
          );
        }
      } else {
        const table = channelMemberOverwritesTable;
        const where = and(
          eq(table.channelId, BigInt(channelId)),
          eq(table.userId, BigInt(targetId)),
        );

        const updated =
          await execNormalized<APIChannelPermissionOverwrite | null>(
            db
              .update(table)
              .set({ allow: allowBits, deny: denyBits, updatedAt: new Date() })
              .where(where)
              .returning()
              .then((rows) => rows[0] ?? null),
          );

        if (!updated) {
          await execNormalized<APIChannelPermissionOverwrite | null>(
            db
              .insert(table)
              .values({
                channelId: BigInt(channelId),
                spaceId: BigInt(channel.spaceId),
                userId: BigInt(targetId),
                allow: allowBits,
                deny: denyBits,
              })
              .returning()
              .then((rows) => rows[0] ?? null),
          );
        }
      }

      await deleteCache("channel", channelId);

      const updatedChannel = await getChannel(channelId);
      if (!updatedChannel)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to re-fetch channel after overwrite upsert",
        );

      res.status(HttpStatusCode.Success).json(updatedChannel);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(channel.spaceId!),
        },
        {
          label: "event:ChannelUpdate",
          run: () =>
            emitEvent({
              event: "ChannelUpdate",
              channel_id: updatedChannel.id,
              data: updatedChannel,
            }),
        },
        {
          label: "cache:set:channel",
          run: () => setCache("channel", updatedChannel.id, updatedChannel),
        },
        {
          label: "cache:invalidate:channelOverwrites",
          run: () => invalidateCache("channelOverwrites", channel.spaceId!),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", channel.spaceId!),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId, targetId } = validateOverwriteParams.parse(req.params);

      const { type } = z
        .object({ type: z.enum(["role", "member"]).default("role") })
        .parse(req.query);

      const channel = await getChannel(channelId);
      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (!channel.spaceId)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Permission overwrites can only be removed from space channels",
        );

      const { space, permissions } = await requireChannelPermissions({
        channelId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      await assertCanChangeOverwrite({
        space,
        channelId,
        actorId: user.id,
        actorBits: permissions.bits,
        targetId,
        type,
        allow: 0n,
        deny: 0n,
        requireMembership: false,
      });

      let deleted: APIChannelPermissionOverwrite | null;

      if (type === "role") {
        deleted = await execNormalized<APIChannelPermissionOverwrite | null>(
          db
            .delete(channelRoleOverwritesTable)
            .where(
              and(
                eq(channelRoleOverwritesTable.channelId, BigInt(channelId)),
                eq(channelRoleOverwritesTable.roleId, BigInt(targetId)),
              ),
            )
            .returning()
            .then((rows) => rows[0] ?? null),
        );
      } else {
        deleted = await execNormalized<APIChannelPermissionOverwrite | null>(
          db
            .delete(channelMemberOverwritesTable)
            .where(
              and(
                eq(channelMemberOverwritesTable.channelId, BigInt(channelId)),
                eq(channelMemberOverwritesTable.userId, BigInt(targetId)),
              ),
            )
            .returning()
            .then((rows) => rows[0] ?? null),
        );
      }

      if (!deleted)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Permission overwrite not found",
        );

      await deleteCache("channel", channelId);

      const updatedChannel = await getChannel(channelId);
      if (!updatedChannel)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to re-fetch channel after overwrite delete",
        );

      res.status(HttpStatusCode.Success).json(updatedChannel);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(channel.spaceId!),
        },
        {
          label: "event:ChannelUpdate",
          run: () =>
            emitEvent({
              event: "ChannelUpdate",
              channel_id: updatedChannel.id,
              data: updatedChannel,
            }),
        },
        {
          label: "cache:set:channel",
          run: () => setCache("channel", updatedChannel.id, updatedChannel),
        },
        {
          label: "cache:invalidate:channelOverwrites",
          run: () => invalidateCache("channelOverwrites", channel.spaceId!),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", channel.spaceId!),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }
}
