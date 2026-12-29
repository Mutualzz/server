import {
  db,
  expressionsTable,
  rolesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  usersTable,
} from "@mutualzz/database";
import {
  type APIRole,
  ExpressionType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  bucketName,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  fireAndForgetAll,
  generateHash,
  getMember,
  getSpace,
  getSpaceHydrated,
  requireSpacePermissions,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import {
  imageFileValidator,
  ROLE_MEMBERS_PAGE_SIZE,
  validateRoleIcon,
  validateRoleMembersQuery,
  validateRoleParams,
  validateRoleUpdate,
  validateSpaceParam,
  zMultipartCrop,
} from "@mutualzz/validators";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import { and, asc, count, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  assertEveryoneUpdateRules,
  assertHierarchyCanAffectRole,
  assertHierarchyCanSetPosition,
  assertNoPermissionEscalation,
  assertNotBotRole,
  assertNotEveryoneDelete,
  getActorTopRolePosition,
} from "@mutualzz/rest/util";
import { getCache, invalidateCache } from "@mutualzz/cache";
import { permissionFlags } from "@mutualzz/bitfield";
import {
  auditReason,
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import { loadSpaceMembers, nameMatches, VoiceRemote } from "@mutualzz/gateway";

const ROLE_AUDIT_KEYS = [
  "name",
  "color",
  "style",
  "position",
  "mentionable",
  "hoist",
  "allow",
  "deny",
] as const;

export default class RolesController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateSpaceParam.parse(req.params);

      const space = await getSpace(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      if (BigInt(space.ownerId) !== BigInt(user.id)) {
        const me = await getMember(space.id, user.id);
        if (!me)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "You are not a member of this space",
          );
      }

      let roles = await getCache("roles", spaceId);
      if (roles) return res.status(HttpStatusCode.Success).json(roles);

      roles = await execNormalizedMany<APIRole>(
        db.query.rolesTable.findMany({
          where: eq(rolesTable.spaceId, BigInt(spaceId)),
          orderBy: asc(rolesTable.position),
        }),
      );

      res.status(HttpStatusCode.Success).json(roles);
    } catch (err) {
      next(err);
    }
  }

  static async getMemberCounts(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParam.parse(req.params);

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const rows = await db
        .select({ roleId: spaceMemberRolesTable.roleId, members: count() })
        .from(spaceMemberRolesTable)
        .where(eq(spaceMemberRolesTable.spaceId, BigInt(spaceId)))
        .groupBy(spaceMemberRolesTable.roleId);

      res
        .status(HttpStatusCode.Success)
        .json(
          Object.fromEntries(
            rows.map((row) => [String(row.roleId), row.members]),
          ),
        );
    } catch (err) {
      next(err);
    }
  }

  static async getMembers(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, roleId } = validateRoleParams.parse(req.params);
      const { q, offset } = validateRoleMembersQuery.parse(req.query);

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const rows = await db
        .select({ userId: spaceMemberRolesTable.userId })
        .from(spaceMemberRolesTable)
        .innerJoin(
          spaceMembersTable,
          and(
            eq(spaceMembersTable.spaceId, spaceMemberRolesTable.spaceId),
            eq(spaceMembersTable.userId, spaceMemberRolesTable.userId),
          ),
        )
        .innerJoin(usersTable, eq(usersTable.id, spaceMemberRolesTable.userId))
        .where(
          and(
            eq(spaceMemberRolesTable.spaceId, BigInt(spaceId)),
            eq(spaceMemberRolesTable.roleId, BigInt(roleId)),
            q ? nameMatches(q) : undefined,
          ),
        )
        .orderBy(
          sql`lower(coalesce(${spaceMembersTable.nickname}, ${usersTable.globalName}, ${usersTable.username}))`,
          spaceMemberRolesTable.userId,
        )
        .limit(ROLE_MEMBERS_PAGE_SIZE + 1)
        .offset(offset);

      const pageUserIds = rows
        .slice(0, ROLE_MEMBERS_PAGE_SIZE)
        .map((row) => String(row.userId));
      const loaded = await loadSpaceMembers(spaceId, pageUserIds);

      res.status(HttpStatusCode.Success).json({
        members: pageUserIds.flatMap((memberId) => loaded.get(memberId) ?? []),
        hasMore: rows.length > ROLE_MEMBERS_PAGE_SIZE,
      });
    } catch (err) {
      next(err);
    }
  }

  static async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, roleId } = validateRoleParams.parse(req.params);

      const space = await getSpace(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      if (BigInt(space.ownerId) !== BigInt(user.id)) {
        const me = await getMember(space.id, user.id);
        if (!me)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "You are not a member of this space",
          );
      }

      let role = await getCache("role", roleId);
      if (role) return res.status(HttpStatusCode.Success).json(role);

      role = await execNormalized<APIRole | null>(
        db
          .select()
          .from(rolesTable)
          .where(
            and(
              eq(rolesTable.id, BigInt(roleId)),
              eq(rolesTable.spaceId, BigInt(spaceId)),
            ),
          )
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!role)
        throw new HttpException(HttpStatusCode.NotFound, "Role not found");

      res.status(HttpStatusCode.Success).json(role);
    } catch (err) {
      next(err);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateSpaceParam.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const { newRole, shiftedRoles } = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${spaceId}, 1))`,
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

        const newRole = await tx
          .insert(rolesTable)
          .values({
            id: BigInt(Snowflake.generate()),
            spaceId: BigInt(spaceId),
            name: "New Role",
            color: "#99aab5",
            position: 1,
            allow: 0n,
            deny: 0n,
          })
          .returning()
          .then((res) => (res.length ? res[0] : null));

        return { newRole, shiftedRoles };
      });

      if (!newRole)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create role",
        );

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "role.create",
        targetId: newRole.id,
        changes: createdAuditChanges(newRole, ROLE_AUDIT_KEYS),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(newRole);

      fireAndForgetAll([
        {
          label: "event:RoleCreate",
          run: () =>
            emitEvent({
              event: "RoleCreate",
              space_id: space.id,
              data: newRole,
            }),
        },
        ...shiftedRoles.map((role) => ({
          label: `event:RoleUpdate:${role.id}`,
          run: () =>
            emitEvent({
              event: "RoleUpdate",
              space_id: space.id,
              data: role,
            }),
        })),
        {
          label: "cache:invalidate:everyoneRole",
          run: () => invalidateCache("everyoneRole", spaceId),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", spaceId),
        },
      ]);
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, roleId } = validateRoleParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      // Must have ManageRoles (Admin/Owner passes too)
      const { permissions: actorPermissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      assertNotEveryoneDelete(spaceId, roleId);

      const role = await db
        .select()
        .from(rolesTable)
        .where(
          and(
            eq(rolesTable.id, BigInt(roleId)),
            eq(rolesTable.spaceId, BigInt(spaceId)),
          ),
        )
        .then((res) => (res.length ? res[0] : null));

      if (!role)
        throw new HttpException(HttpStatusCode.NotFound, "Role not found");

      assertNotBotRole(role);

      const actorIsOwner = String(user.id) === String(space.ownerId);
      const actorIsAdmin =
        (actorPermissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      if (!actorIsOwner && !actorIsAdmin) {
        const actorTopPos = await getActorTopRolePosition(
          String(spaceId),
          String(user.id),
        );
        assertHierarchyCanAffectRole(
          actorIsOwner,
          actorIsAdmin,
          actorTopPos,
          role.position,
        );
      }

      await db
        .delete(rolesTable)
        .where(
          and(
            eq(rolesTable.id, BigInt(roleId)),
            eq(rolesTable.spaceId, BigInt(spaceId)),
          ),
        )
        .execute();

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "role.delete",
        targetId: role.id,
        changes: deletedAuditChanges(role, ROLE_AUDIT_KEYS),
        metadata: { name: role.name },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json({
        id: role.id,
        spaceId: space.id,
      });

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
        },
        ...(role.icon
          ? [
              {
                label: "s3:delete:roleIcon",
                run: () =>
                  RolesController.deleteStoredRoleIcon(
                    String(role.id),
                    role.icon!,
                  ),
              },
            ]
          : []),
        {
          label: "event:RoleDelete",
          run: () =>
            emitEvent({
              event: "RoleDelete",
              space_id: space.id,
              data: {
                id: role.id,
                spaceId: space.id,
              },
            }),
        },
        {
          label: "cache:invalidate:channelOverwrites",
          run: () => invalidateCache("channelOverwrites", spaceId),
        },
        {
          label: "cache:invalidate:everyoneRole",
          run: () => invalidateCache("everyoneRole", spaceId),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", spaceId),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, roleId } = validateRoleParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const { permissions: actorPermissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const role = await execNormalized<APIRole | null>(
        db
          .select()
          .from(rolesTable)
          .where(
            and(
              eq(rolesTable.id, BigInt(roleId)),
              eq(rolesTable.spaceId, BigInt(spaceId)),
            ),
          )
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!role)
        throw new HttpException(HttpStatusCode.NotFound, "Role not found");

      const { name, color, style, position, mentionable, hoist, allow, deny } =
        validateRoleUpdate.parse(req.body);

      assertEveryoneUpdateRules(spaceId, role, { name, position });

      const actorIsOwner = String(user.id) === String(space.ownerId);
      const actorIsAdmin =
        (actorPermissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      const actorBits = actorPermissions.bits;

      let actorTopPos = -1;
      if (!actorIsOwner && !actorIsAdmin) {
        actorTopPos = await getActorTopRolePosition(
          String(spaceId),
          String(user.id),
        );

        assertHierarchyCanAffectRole(
          actorIsOwner,
          actorIsAdmin,
          actorTopPos,
          role.position,
        );

        if (position != null) {
          assertHierarchyCanSetPosition(
            actorIsOwner,
            actorIsAdmin,
            actorTopPos,
            position,
          );
        }
      }

      // Prevent permission escalation on allow bits
      if (allow != null) {
        const newBits = BigInt(allow);
        assertNoPermissionEscalation(
          actorIsOwner,
          actorIsAdmin,
          actorBits,
          newBits,
        );
      }

      if (deny != null)
        assertNoPermissionEscalation(
          actorIsOwner,
          actorIsAdmin,
          actorBits,
          BigInt(role.deny ?? 0n) ^ BigInt(deny),
        );

      const updatedRole = await db
        .update(rolesTable)
        .set({
          name: name ?? role.name,
          color: color ?? role.color,
          style: style === undefined ? (role.style ?? null) : style,
          position: position ?? role.position,
          mentionable: mentionable ?? role.mentionable,
          hoist: hoist ?? role.hoist,
          allow: allow == null ? BigInt(role.allow) : BigInt(allow),
          deny: deny == null ? BigInt(role.deny) : BigInt(deny),
        })
        .where(
          and(
            eq(rolesTable.id, BigInt(roleId)),
            eq(rolesTable.spaceId, BigInt(spaceId)),
          ),
        )
        .returning()
        .then((res) => (res.length ? res[0] : null));

      if (!updatedRole)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update role",
        );

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "role.update",
        targetId: updatedRole.id,
        changes: diffAuditChanges(role, updatedRole, ROLE_AUDIT_KEYS),
        metadata: { name: updatedRole.name },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(updatedRole);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
        },
        {
          label: "event:RoleUpdate",
          run: () =>
            emitEvent({
              event: "RoleUpdate",
              space_id: space.id,
              data: updatedRole,
            }),
        },
        {
          label: "cache:invalidate:channelOverwrites",
          run: () => invalidateCache("channelOverwrites", spaceId),
        },
        {
          label: "cache:invalidate:everyoneRole",
          run: () => invalidateCache("everyoneRole", spaceId),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", spaceId),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  private static async loadIconEditableRole(req: Request) {
    const { user } = req;
    const { spaceId, roleId } = validateRoleParams.parse(req.params);

    const space = await getSpaceHydrated(spaceId);
    if (!space)
      throw new HttpException(HttpStatusCode.NotFound, "Space not found");

    const { permissions: actorPermissions } = await requireSpacePermissions({
      spaceId,
      userId: user.id,
      needed: ["ManageRoles"],
    });

    const role = await execNormalized<APIRole | null>(
      db
        .select()
        .from(rolesTable)
        .where(
          and(
            eq(rolesTable.id, BigInt(roleId)),
            eq(rolesTable.spaceId, BigInt(spaceId)),
          ),
        )
        .then((res) => (res.length ? res[0] : null)),
    );

    if (!role)
      throw new HttpException(HttpStatusCode.NotFound, "Role not found");

    if (String(role.id) === String(spaceId))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "The default role cannot have an icon",
      );

    const actorIsOwner = String(user.id) === String(space.ownerId);
    const actorIsAdmin =
      (actorPermissions.bits & permissionFlags.Administrator) ===
      permissionFlags.Administrator;

    if (!actorIsOwner && !actorIsAdmin) {
      const actorTopPos = await getActorTopRolePosition(
        String(spaceId),
        String(user.id),
      );

      assertHierarchyCanAffectRole(
        actorIsOwner,
        actorIsAdmin,
        actorTopPos,
        role.position,
      );
    }

    return { space, role };
  }

  private static async storeRoleIcon(
    roleId: string,
    buffer: Buffer | Uint8Array,
    isGif: boolean,
  ) {
    const iconHash = generateHash(buffer, isGif);
    const storedExt = isGif ? "gif" : "png";

    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Body: buffer,
        Key: `icons/roles/${roleId}/${iconHash}.${storedExt}`,
        ContentType: isGif ? "image/gif" : "image/png",
      }),
    );

    return iconHash;
  }

  private static async deleteStoredRoleIcon(roleId: string, icon: string) {
    const ext = icon.startsWith("a_") ? "gif" : "png";
    try {
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: `icons/roles/${roleId}/${icon}.${ext}`,
        }),
      );
    } catch {}
  }

  private static async saveRoleIcon(
    req: Request,
    res: Response,
    spaceId: string,
    role: APIRole,
    values: { icon: string | null; unicodeEmoji: string | null },
  ) {
    const updatedRole = await db
      .update(rolesTable)
      .set(values)
      .where(
        and(
          eq(rolesTable.id, BigInt(role.id)),
          eq(rolesTable.spaceId, BigInt(spaceId)),
        ),
      )
      .returning()
      .then((rows) => (rows.length ? rows[0] : null));

    if (!updatedRole)
      throw new HttpException(
        HttpStatusCode.InternalServerError,
        "Failed to update role icon",
      );

    recordSpaceAudit({
      spaceId,
      actorId: req.user.id,
      action: "role.update",
      targetId: updatedRole.id,
      changes: diffAuditChanges(role, updatedRole, ["icon", "unicodeEmoji"]),
      metadata: { name: updatedRole.name },
      reason: auditReason(req),
    });

    res.status(HttpStatusCode.Success).json(updatedRole);

    fireAndForgetAll([
      {
        label: "event:RoleUpdate",
        run: () =>
          emitEvent({
            event: "RoleUpdate",
            space_id: spaceId,
            data: updatedRole,
          }),
      },
      {
        label: "cache:invalidate:memberRoles",
        run: () => invalidateCache("memberRoles", spaceId),
      },
      {
        label: "cache:invalidate:spaceHydrated",
        run: () => invalidateCache("spaceHydrated", spaceId),
      },
      ...(role.icon && role.icon !== values.icon
        ? [
            {
              label: "s3:delete:roleIcon",
              run: () =>
                RolesController.deleteStoredRoleIcon(
                  String(role.id),
                  role.icon!,
                ),
            },
          ]
        : []),
    ]);
  }

  static async setIcon(req: Request, res: Response, next: NextFunction) {
    try {
      const { space, role } = await RolesController.loadIconEditableRole(req);
      const spaceId = String(space.id);
      const roleId = String(role.id);

      const iconFile = imageFileValidator.optional().parse(req.file);

      if (iconFile) {
        const isGif = iconFile.mimetype === "image/gif";
        let buffer: Buffer | Uint8Array = iconFile.buffer;

        if (isGif) {
          const crop = zMultipartCrop
            .optional()
            .parse(req.body.crop || undefined);
          if (crop) {
            buffer = await sharp(buffer, { animated: true })
              .extract({
                left: crop.x,
                top: crop.y,
                width: crop.width,
                height: crop.height,
              })
              .toBuffer();
          }
        }

        const icon = await RolesController.storeRoleIcon(roleId, buffer, isGif);
        await RolesController.saveRoleIcon(req, res, spaceId, role, {
          icon,
          unicodeEmoji: null,
        });
        return;
      }

      const body = validateRoleIcon.parse(req.body);

      if ("unicodeEmoji" in body) {
        await RolesController.saveRoleIcon(req, res, spaceId, role, {
          icon: null,
          unicodeEmoji: body.unicodeEmoji,
        });
        return;
      }

      const expression = await db.query.expressionsTable.findFirst({
        where: and(
          eq(expressionsTable.id, BigInt(body.emojiId)),
          eq(expressionsTable.type, ExpressionType.Emoji),
          or(
            eq(expressionsTable.spaceId, BigInt(spaceId)),
            and(
              isNull(expressionsTable.spaceId),
              eq(expressionsTable.authorId, BigInt(req.user.id)),
            ),
          ),
        ),
      });

      if (!expression)
        throw new HttpException(HttpStatusCode.NotFound, "Emoji not found");

      const isGif = expression.assetHash.startsWith("a_");
      const ext = isGif ? "gif" : "png";

      let emojiBuffer: Uint8Array;
      try {
        const { Body } = await s3Client.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: `expressions/${expression.id}/${expression.assetHash}.${ext}`,
          }),
        );
        if (!Body) throw new Error("Empty body");
        emojiBuffer = await Body.transformToByteArray();
      } catch {
        throw new HttpException(HttpStatusCode.NotFound, "Emoji not found");
      }

      const icon = await RolesController.storeRoleIcon(
        roleId,
        emojiBuffer,
        isGif,
      );
      await RolesController.saveRoleIcon(req, res, spaceId, role, {
        icon,
        unicodeEmoji: null,
      });
    } catch (err) {
      next(err);
    }
  }

  static async removeIcon(req: Request, res: Response, next: NextFunction) {
    try {
      const { space, role } = await RolesController.loadIconEditableRole(req);

      await RolesController.saveRoleIcon(req, res, String(space.id), role, {
        icon: null,
        unicodeEmoji: null,
      });
    } catch (err) {
      next(err);
    }
  }
}
