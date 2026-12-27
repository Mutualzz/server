import {
  channelMemberOverwritesTable,
  channelRoleOverwritesTable,
  db,
  rolesTable,
} from "@mutualzz/database";
import type { APIChannelPermissionOverwrite, APISpace } from "@mutualzz/types";
import {
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
} from "@mutualzz/types";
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
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";

const validateOverwriteParams = z.object({
  channelId: z.string("Invalid Channel ID"),
  targetId: z.string("Invalid Target ID"),
});

const validateOverwriteBody = z.object({
  allow: z.union([z.string(), z.bigint()]).optional(),
  deny: z.union([z.string(), z.bigint()]).optional(),
});

const MAX_OVERWRITES = 500;

const overwriteBits = z
  .string()
  .regex(/^\d{1,19}$/, "Invalid permission bits")
  .default("0");

const validateOverwritesBody = z.object({
  overwrites: z
    .array(
      z.object({
        id: z.string().regex(/^\d{1,19}$/, "Invalid Target ID"),
        type: z.enum(["role", "member"]),
        allow: overwriteBits,
        deny: overwriteBits,
      }),
    )
    .max(MAX_OVERWRITES),
});

const overwriteTargetKey = (type: "role" | "member", id: string | bigint) =>
  `${type}:${BigInt(id)}`;

async function getStoredOverwrites(channelId: string) {
  const [roleRows, memberRows] = await Promise.all([
    db
      .select({
        id: channelRoleOverwritesTable.roleId,
        allow: channelRoleOverwritesTable.allow,
        deny: channelRoleOverwritesTable.deny,
      })
      .from(channelRoleOverwritesTable)
      .where(eq(channelRoleOverwritesTable.channelId, BigInt(channelId))),
    db
      .select({
        id: channelMemberOverwritesTable.userId,
        allow: channelMemberOverwritesTable.allow,
        deny: channelMemberOverwritesTable.deny,
      })
      .from(channelMemberOverwritesTable)
      .where(eq(channelMemberOverwritesTable.channelId, BigInt(channelId))),
  ]);

  return [
    ...roleRows.map((row) => ({ ...row, type: "role" as const })),
    ...memberRows.map((row) => ({ ...row, type: "member" as const })),
  ];
}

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

    const isSelf = BigInt(targetId) === BigInt(actorId);
    if (!bypassesHierarchy && !isSelf) {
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
  static async replace(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId } = validateOverwriteParams
        .pick({ channelId: true })
        .parse(req.params);
      const { overwrites } = validateOverwritesBody.parse(req.body);

      const channel = await getChannel(channelId);
      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (!channel.spaceId || isThreadChannelType(channel.type))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Permission overwrites can only be set on space channels",
        );
      const spaceId = channel.spaceId;

      const { space, permissions } = await requireChannelPermissions({
        channelId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const stored = new Map(
        (await getStoredOverwrites(channelId)).map((overwrite) => [
          overwriteTargetKey(overwrite.type, overwrite.id),
          overwrite,
        ]),
      );
      const requested = new Map(
        overwrites.map((overwrite) => [
          overwriteTargetKey(overwrite.type, overwrite.id),
          {
            id: BigInt(overwrite.id),
            type: overwrite.type,
            allow: BigInt(overwrite.allow),
            deny: BigInt(overwrite.deny),
          },
        ]),
      );

      const changed = [...requested].flatMap(([key, overwrite]) => {
        const previous = stored.get(key) ?? null;
        const isUnchanged =
          previous?.allow === overwrite.allow &&
          previous?.deny === overwrite.deny;
        return isUnchanged ? [] : [{ ...overwrite, previous }];
      });
      const removed = [...stored]
        .filter(([key]) => !requested.has(key))
        .map(([, overwrite]) => overwrite);

      if (changed.length === 0 && removed.length === 0) {
        res.status(HttpStatusCode.Success).json(channel);
        return;
      }

      for (const { id, type, allow, deny } of changed)
        await assertCanChangeOverwrite({
          space,
          channelId,
          actorId: user.id,
          actorBits: permissions.bits,
          targetId: id.toString(),
          type,
          allow,
          deny,
          requireMembership: true,
        });

      for (const { id, type } of removed)
        await assertCanChangeOverwrite({
          space,
          channelId,
          actorId: user.id,
          actorBits: permissions.bits,
          targetId: id.toString(),
          type,
          allow: 0n,
          deny: 0n,
          requireMembership: false,
        });

      await db.transaction(async (tx) => {
        for (const { id, type } of removed) {
          if (type === "role")
            await tx
              .delete(channelRoleOverwritesTable)
              .where(
                and(
                  eq(channelRoleOverwritesTable.channelId, BigInt(channelId)),
                  eq(channelRoleOverwritesTable.roleId, id),
                ),
              );
          else
            await tx
              .delete(channelMemberOverwritesTable)
              .where(
                and(
                  eq(channelMemberOverwritesTable.channelId, BigInt(channelId)),
                  eq(channelMemberOverwritesTable.userId, id),
                ),
              );
        }

        for (const { id, type, allow, deny } of changed) {
          const values = {
            channelId: BigInt(channelId),
            spaceId: BigInt(spaceId),
            allow,
            deny,
          };
          const set = { allow, deny, updatedAt: new Date() };

          if (type === "role")
            await tx
              .insert(channelRoleOverwritesTable)
              .values({ ...values, roleId: id })
              .onConflictDoUpdate({
                target: [
                  channelRoleOverwritesTable.channelId,
                  channelRoleOverwritesTable.roleId,
                ],
                set,
              });
          else
            await tx
              .insert(channelMemberOverwritesTable)
              .values({ ...values, userId: id })
              .onConflictDoUpdate({
                target: [
                  channelMemberOverwritesTable.channelId,
                  channelMemberOverwritesTable.userId,
                ],
                set,
              });
        }
      });

      await Promise.all([
        deleteCache("channel", channelId),
        invalidateCache("channelOverwrites", spaceId),
        invalidateCache("spaceHydrated", spaceId),
      ]);

      const updatedChannel = await getChannel(channelId);
      if (!updatedChannel)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to re-fetch channel after overwrite update",
        );

      const reason = auditReason(req);
      for (const { id, type, allow, deny, previous } of changed)
        recordSpaceAudit({
          spaceId,
          actorId: user.id,
          action: "channel.overwrite_update",
          targetId: channelId,
          changes: diffAuditChanges(
            {
              allow: previous?.allow ?? 0n,
              deny: previous?.deny ?? 0n,
            },
            { allow, deny },
          ),
          metadata: {
            name: channel.name,
            targetType: type,
            overwriteTargetId: id.toString(),
          },
          reason,
        });
      for (const { id, type, allow, deny } of removed)
        recordSpaceAudit({
          spaceId,
          actorId: user.id,
          action: "channel.overwrite_delete",
          targetId: channelId,
          changes: diffAuditChanges({ allow, deny }, null, ["allow", "deny"]),
          metadata: {
            name: channel.name,
            targetType: type,
            overwriteTargetId: id.toString(),
          },
          reason,
        });

      res.status(HttpStatusCode.Success).json(updatedChannel);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(spaceId),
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
      ]);
    } catch (err) {
      next(err);
    }
  }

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

      const previousOverwrite = await getExistingOverwrite(
        channelId,
        targetId,
        type,
      );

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

      recordSpaceAudit({
        spaceId: channel.spaceId,
        actorId: user.id,
        action: "channel.overwrite_update",
        targetId: channelId,
        changes: diffAuditChanges(previousOverwrite, {
          allow: allowBits,
          deny: denyBits,
        }),
        metadata: {
          name: channel.name,
          targetType: type,
          overwriteTargetId: targetId,
        },
        reason: auditReason(req),
      });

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

      if (deleted)
        recordSpaceAudit({
          spaceId: channel.spaceId,
          actorId: user.id,
          action: "channel.overwrite_delete",
          targetId: channelId,
          changes: diffAuditChanges(deleted, null, ["allow", "deny"]),
          metadata: {
            name: channel.name,
            targetType: type,
            overwriteTargetId: targetId,
          },
          reason: auditReason(req),
        });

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
