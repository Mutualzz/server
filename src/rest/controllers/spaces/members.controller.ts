import {
  deleteCache,
  getCache,
  invalidateCache,
  setCache,
} from "@mutualzz/cache";
import {
  allowLongStatements,
  channelsTable,
  db,
  invitesTable,
  messagesTable,
  rolesTable,
  spaceBansTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  spaceOnboardingTable,
  spacesTable,
  toPublicUser,
  userSettingsTable,
  voiceModerationTable,
} from "@mutualzz/database";
import {
  type APIMessage,
  type APISpaceMember,
  type APIUserSettings,
  ChannelType,
  HttpException,
  HttpStatusCode,
  InviteType,
  SpaceJoinSource,
  SpaceMemberEventType,
} from "@mutualzz/types";
import {
  assertSpaceNotInLockdown,
  attachMemberCounts,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  filterVisibleChannelsForUser,
  fireAndForget,
  fireAndForgetAll,
  getMember,
  getMemberRoles,
  getChannel,
  getEveryoneRole,
  resolveSpacePermissions,
  getSpaceHydrated,
  getUser,
  publicUserColumns,
  requireSpacePermissions,
  clearTypingEmojisLater,
} from "@mutualzz/util";
import {
  validateMemberBanBody,
  validateMemberTimeoutBody,
  validateMembersActionParams,
  validateMembersAddBody,
  validateMembersAddParams,
  validateMembersGetAllParams,
  validateMembersGetAllQuery,
  validateMembersRemoveMeParams,
  validateMemberVoiceModerationBody,
  validateRoleMemberParams,
  validateRoleParams,
} from "@mutualzz/validators";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  isSpaceDiscoverable,
  MAX_TIMEOUT_MS,
  memberFlags,
  permissionFlags,
} from "@mutualzz/bitfield";
import { isSpaceVanityCode } from "@mutualzz/util/vanityInvites";
import dayjs from "dayjs";
import { VoiceRemote } from "@mutualzz/gateway";
import {
  handleSpaceMemberAdded,
  handleSpaceMemberRemoved,
} from "@mutualzz/minecraft";
import { z } from "zod";
import {
  assertHierarchyCanAffectRole,
  assertNotBotRole,
  getActorTopRolePosition,
} from "@mutualzz/rest/util";
import { canSeeNsfw, isNsfwSpace } from "@mutualzz/util/nsfw";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import { removeBotRole } from "@mutualzz/util/botInstall";
import { announceCommandsUpdate } from "@mutualzz/util/commandUpdates";
import { postMemberJoinMessage } from "@mutualzz/util/systemChannel";
import { applyMemberTimeout } from "@mutualzz/util/memberTimeout";
import {
  recordMemberJoin,
  recordMemberLeave,
} from "@mutualzz/util/spaceInsights";

function topPos(rows: { position: number }[]) {
  let t = -1;
  for (const r of rows) t = Math.max(t, r.position);
  return t;
}

const announceBulkDelete = async (
  spaceId: string,
  messages: Pick<APIMessage, "id" | "channelId">[],
) => {
  if (messages.length === 0) return;

  const channelIds = [
    ...new Set(messages.map((message) => String(message.channelId))),
  ];

  await Promise.all([
    ...messages.map((message) => deleteCache("message", String(message.id))),
    ...channelIds.map((channelId) => invalidateCache("messages", channelId)),
  ]);

  await emitEvent({
    event: "MessageDeleteBulk",
    space_id: spaceId,
    data: messages.map((message) => ({
      id: message.id,
      channelId: message.channelId,
    })),
  });
};

export default class MembersController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateMembersGetAllParams.parse(req.params);
      const { limit } = validateMembersGetAllQuery.parse(req.query);

      const space = await getSpaceHydrated(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const me = await getMember(space.id, user.id, true);
      if (!me)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );

      const visibleChannels = filterVisibleChannelsForUser(
        space,
        BigInt(user.id),
        (await getMemberRoles(space.id, user.id)).map((role) =>
          String(role.id),
        ),
      );

      if (visibleChannels.length === 0)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have access to any channels in this space",
        );

      const cacheKey = `${space.id}:${limit ?? "all"}`;
      let members = await getCache("spaceMembers", cacheKey);
      if (!members)
        members = await execNormalizedMany<APISpaceMember>(
          db.query.spaceMembersTable.findMany({
            with: {
              user: {
                columns: publicUserColumns,
              },
            },
            where: eq(spaceMembersTable.spaceId, BigInt(space.id)),
            limit,
          }),
        );

      res.status(HttpStatusCode.Success).json(members);

      fireAndForget(() => setCache("spaceMembers", cacheKey, members), {
        label: "cache:set:spaceMembers",
        meta: {
          spaceId: space.id,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const me = await getMember(space.id, user.id, true);
      if (!me)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Not a member of this space",
        );

      const visibleChannels = filterVisibleChannelsForUser(
        space,
        BigInt(user.id),
        (await getMemberRoles(space.id, user.id)).map((role) =>
          String(role.id),
        ),
      );

      if (visibleChannels.length === 0)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have access to any channels in this space",
        );

      const member = await getMember(space.id, userId || user.id);
      if (!member)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      return res.status(HttpStatusCode.Success).json(member);
    } catch (err) {
      next(err);
    }
  }

  static async unban(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["BanMembers"],
      });

      const ban = await db.query.spaceBansTable.findFirst({
        where: and(
          eq(spaceBansTable.spaceId, BigInt(space.id)),
          eq(spaceBansTable.userId, BigInt(userId)),
        ),
      });

      if (!ban)
        throw new HttpException(HttpStatusCode.NotFound, "Ban not found");

      await db
        .delete(spaceBansTable)
        .where(
          and(
            eq(spaceBansTable.spaceId, BigInt(space.id)),
            eq(spaceBansTable.userId, BigInt(userId)),
          ),
        );

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.unban",
        targetId: userId,
        metadata: { banReason: ban.reason },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json({ spaceId, userId });

      fireAndForgetAll([
        {
          label: "event:SpaceBanRemove",
          run: () =>
            emitEvent({
              event: "SpaceBanRemove",
              space_id: space.id,
              data: { spaceId, userId },
            }),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${ban.userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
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

  static async addMe(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateMembersAddParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const existingBan = await db.query.spaceBansTable.findFirst({
        where: and(
          eq(spaceBansTable.spaceId, BigInt(space.id)),
          eq(spaceBansTable.userId, BigInt(user.id)),
        ),
      });

      if (existingBan)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are banned from this space",
        );

      const member = await getMember(space.id, user.id);
      if (member) return res.status(HttpStatusCode.Success).json(member);

      assertSpaceNotInLockdown(space);

      if (isNsfwSpace(space) && !(await canSeeNsfw(user.id)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This space is NSFW. Age verification is required to join",
        );

      const joinBody = validateMembersAddBody.parse(req.body);
      const inviteBody = "discovery" in joinBody ? null : joinBody;

      if (!inviteBody && !isSpaceDiscoverable(space.flags))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This space can't be joined from Explore",
        );

      const isVanityJoin =
        inviteBody !== null && isSpaceVanityCode(space, inviteBody.code);

      const newMember = await db.transaction(async (tx) => {
        if (inviteBody && !isVanityJoin) {
          const { channelId, code } = inviteBody;
          const invite = await tx.query.invitesTable.findFirst({
            where: and(
              eq(invitesTable.code, code),
              eq(invitesTable.channelId, BigInt(channelId)),
              eq(invitesTable.spaceId, BigInt(space.id)),
            ),
          });

          if (!invite)
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid invite code",
            );

          const inviteChannel = await tx.query.channelsTable.findFirst({
            columns: { id: true },
            where: and(
              eq(channelsTable.id, BigInt(channelId)),
              eq(channelsTable.spaceId, BigInt(space.id)),
            ),
          });

          if (!inviteChannel)
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid invite code",
            );

          if (invite.expiresAt && dayjs().isAfter(dayjs(invite.expiresAt))) {
            await tx.delete(invitesTable).where(eq(invitesTable.code, code));

            await deleteCache("invite", code);
            await invalidateCache("invites", space.id);

            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invite expired",
            );
          }

          if (invite.type !== InviteType.Space)
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid invite",
            );

          const maxUses = Number(invite.maxUses);
          const uses = Number(invite.uses);

          if (maxUses !== 0 && uses >= maxUses) {
            await tx.delete(invitesTable).where(eq(invitesTable.code, code));

            await deleteCache("invite", code);
            await invalidateCache("invites", space.id);

            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invite has reached its maximum uses",
            );
          }

          const [claimedInvite] = await tx
            .update(invitesTable)
            .set({ uses: sql`${invitesTable.uses} + 1` })
            .where(
              and(
                eq(invitesTable.code, code),
                or(
                  eq(invitesTable.maxUses, 0),
                  lt(invitesTable.uses, invitesTable.maxUses),
                ),
              ),
            )
            .returning({ code: invitesTable.code });

          if (!claimedInvite)
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invite has reached its maximum uses",
            );
        }

        const onboarding = await tx.query.spaceOnboardingTable.findFirst({
          columns: { enabled: true },
          where: eq(spaceOnboardingTable.spaceId, BigInt(space.id)),
        });

        const createdMember = await execNormalized<APISpaceMember | null>(
          tx
            .insert(spaceMembersTable)
            .values({
              spaceId: BigInt(space.id),
              userId: BigInt(user.id),
              joinedAt: new Date(),
              flags:
                (onboarding?.enabled ? memberFlags.OnboardingStarted : 0n) |
                (space.rulesScreeningEnabled ? memberFlags.PendingRules : 0n),
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!createdMember)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to add member to space",
          );

        await tx.insert(spaceMemberRolesTable).values({
          roleId: BigInt(space.id),
          userId: BigInt(user.id),
          spaceId: BigInt(space.id),
        });

        if (isVanityJoin)
          await tx
            .update(spacesTable)
            .set({ vanityUses: sql`${spacesTable.vanityUses} + 1` })
            .where(eq(spacesTable.id, BigInt(space.id)));

        return createdMember;
      });

      recordMemberJoin(
        space.id,
        user.id,
        isVanityJoin
          ? SpaceJoinSource.Vanity
          : inviteBody
            ? SpaceJoinSource.Invite
            : SpaceJoinSource.Explore,
        inviteBody && !isVanityJoin ? inviteBody.code : null,
      );

      const [countedSpace] = await attachMemberCounts([space]);

      const members = await execNormalizedMany<APISpaceMember>(
        db.query.spaceMembersTable.findMany({
          with: {
            user: {
              columns: publicUserColumns,
            },
            roles: true,
          },
          where: and(
            eq(spaceMembersTable.spaceId, BigInt(space.id)),
            eq(spaceMembersTable.userId, BigInt(user.id)),
          ),
        }),
      );

      res.status(HttpStatusCode.Created).json(newMember);

      fireAndForgetAll([
        {
          label: "event:SpaceMemberAdd",
          run: () =>
            emitEvent({
              event: "SpaceMemberAdd",
              space_id: space.id,
              data: newMember,
            }),
        },
        {
          label: "bridge:spaceMemberAdded",
          run: () => handleSpaceMemberAdded(space.id, user.id),
        },
        {
          label: "event:SpaceCreate",
          run: () =>
            emitEvent({
              event: "SpaceCreate",
              user_id: user.id,
              data: {
                ...countedSpace,
                members,
              },
            }),
        },
        {
          label: "message:memberJoin",
          run: () => postMemberJoinMessage(space, toPublicUser(user)),
        },
        {
          label: "cache:set:spaceMember",
          run: () =>
            setCache("spaceMember", `${space.id}:${user.id}`, newMember),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", spaceId),
        },
      ]);

      const settings = await execNormalized<APIUserSettings | null>(
        db
          .insert(userSettingsTable)
          .values({
            userId: BigInt(user.id),
            spacePositions: [BigInt(space.id)],
          })
          .onConflictDoUpdate({
            target: userSettingsTable.userId,
            set: {
              spacePositions: sql`array_prepend(${space.id}, array_remove(COALESCE(${userSettingsTable.spacePositions}, ARRAY[]::bigint[]), ${space.id}))`,
            },
          })
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (settings) {
        fireAndForgetAll([
          {
            label: "event:UserSettingsUpdate",
            run: () =>
              emitEvent({
                event: "UserSettingsUpdate",
                user_id: user.id,
                data: settings,
              }),
          },
          {
            label: "cache:set:userSettings",
            run: () => setCache("userSettings", user.id, settings),
          },
        ]);
      }
    } catch (err) {
      next(err);
    }
  }

  static async removeMe(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateMembersRemoveMeParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      if (BigInt(space.ownerId) === BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Space owner cannot leave the space",
        );

      const member = await getMember(space.id, user.id);
      if (!member)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "You are not a member of this space",
        );

      const wasBot = await removeBotRole(space.id, member.userId);

      await db
        .delete(spaceMembersTable)
        .where(
          and(
            eq(spaceMembersTable.spaceId, BigInt(space.id)),
            eq(spaceMembersTable.userId, BigInt(member.userId)),
          ),
        );

      await deleteCache("memberRoles", `${space.id}:${member.userId}`);
      clearTypingEmojisLater({ spaceId: space.id, userId: member.userId });
      recordMemberLeave(space.id, member.userId, SpaceMemberEventType.Leave);

      res.status(HttpStatusCode.Success).json({
        success: true,
      });

      if (wasBot) announceCommandsUpdate(member.userId, [space.id]);
      fireAndForgetAll([
        {
          label: "voice:kickMemberFromVoice",
          run: () =>
            VoiceRemote.kickMemberFromVoice(
              space.id,
              member.userId,
              "Left space",
            ),
        },
        {
          label: "bridge:spaceMemberRemoved",
          run: () => handleSpaceMemberRemoved(space.id, member.userId, false),
        },
        {
          label: "event:SpaceMemberRemove",
          run: () =>
            emitEvent({
              event: "SpaceMemberRemove",
              space_id: space.id,
              data: {
                spaceId: space.id,
                userId: member.userId,
              },
            }),
        },
        {
          label: "event:SpaceDelete",
          run: () =>
            emitEvent({
              event: "SpaceDelete",
              user_id: user.id,
              data: {
                id: spaceId,
              },
            }),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${member.userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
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

  static async addRole(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId, roleId } = validateRoleMemberParams.parse(
        req.params,
      );

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      if (BigInt(space.ownerId) !== BigInt(user.id)) {
        const me = await getMember(space.id, user.id, true);
        if (!me)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "You are not a member of this space",
          );
      }

      const { permissions: actorPermissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const actorIsOwner = BigInt(space.ownerId) === BigInt(user.id);
      const actorIsAdmin =
        (actorPermissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      const targetMember = await getMember(space.id, userId, true);
      if (!targetMember)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      if (BigInt(roleId) === BigInt(space.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Cannot assign @everyone role",
        );

      const role = await db.query.rolesTable.findFirst({
        where: and(
          eq(rolesTable.id, BigInt(roleId)),
          eq(rolesTable.spaceId, BigInt(space.id)),
        ),
      });

      if (!role)
        throw new HttpException(HttpStatusCode.NotFound, "Role not found");

      assertNotBotRole(role);

      if (!actorIsOwner && !actorIsAdmin) {
        const [actorRoles, targetRoles] = await Promise.all([
          getMemberRoles(space.id, user.id),
          getMemberRoles(space.id, userId),
        ]);

        const actorTop = topPos(actorRoles);
        const targetTop = topPos(targetRoles);

        if (actorTop <= targetTop)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents modifying this member",
          );

        if (actorTop <= role.position)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents assigning this role",
          );
      }

      await db
        .insert(spaceMemberRolesTable)
        .values({
          spaceId: BigInt(space.id),
          userId: BigInt(userId),
          roleId: BigInt(role.id),
        })
        .onConflictDoNothing();

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.role_add",
        targetId: userId,
        metadata: { roleId: role.id, roleName: role.name },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(role);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
        },
        {
          label: "event:SpaceMemberRoleAdd",
          run: () =>
            emitEvent({
              event: "SpaceMemberRoleAdd",
              space_id: space.id,
              data: {
                spaceId,
                userId,
                roleId: role.id,
              },
            }),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", space.id),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async addRoleBulk(req: Request, res: Response, next: NextFunction) {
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

      const { userIds } = z
        .object({
          userIds: z
            .string()
            .array()
            .min(1, "You have to add at least 1 member to one role")
            .max(30, "You can add up to maximum of 30 members to one role"),
        })
        .parse(req.body);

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

      if (role.id === BigInt(space.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Cannot assign @everyone role",
        );

      const actorIsOwner = BigInt(user.id) === BigInt(space.ownerId);
      const actorIsAdmin =
        (actorPermissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      if (!actorIsOwner && !actorIsAdmin) {
        const actorTopPos = await getActorTopRolePosition(spaceId, user.id);
        assertHierarchyCanAffectRole(
          actorIsOwner,
          actorIsAdmin,
          actorTopPos,
          role.position,
        );

        for (const targetUserId of userIds) {
          const targetRoles = await getMemberRoles(space.id, targetUserId);
          const targetTop = topPos(targetRoles);

          if (actorTopPos <= targetTop)
            throw new HttpException(
              HttpStatusCode.Forbidden,
              "Role hierarchy prevents modifying this member",
            );
        }
      }

      const members = await db
        .select()
        .from(spaceMembersTable)
        .where(
          and(
            eq(spaceMembersTable.spaceId, BigInt(spaceId)),
            inArray(spaceMembersTable.userId, userIds.map(BigInt)),
          ),
        );

      if (members.length !== userIds.length) {
        const foundIds = new Set(members.map((m) => String(m.userId)));
        const missing = userIds.filter((id) => !foundIds.has(String(id)));
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `The following users are not members of this space: ${missing.join(", ")}`,
        );
      }

      await db
        .insert(spaceMemberRolesTable)
        .values(
          userIds.map((userId) => ({
            roleId: BigInt(roleId),
            spaceId: BigInt(spaceId),
            userId: BigInt(userId),
          })),
        )
        .onConflictDoNothing();

      const reason = auditReason(req);
      for (const targetUserId of userIds)
        recordSpaceAudit({
          spaceId: space.id,
          actorId: user.id,
          action: "member.role_add",
          targetId: targetUserId,
          metadata: { roleId, roleName: role.name },
          reason,
        });

      res.status(HttpStatusCode.Success).json({ roleId, spaceId, userIds });

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
        },
        {
          label: "event:SpaceMemberRoleAddBulk",
          run: () =>
            emitEvent({
              event: "SpaceMemberRoleAddBulk",
              space_id: space.id,
              data: { roleId, spaceId, userIds },
            }),
        },
        ...userIds.map((userId) => ({
          label: `cache:delete:spaceMember:${userId}`,
          run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
        })),
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", space.id),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async removeRole(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId, roleId } = validateRoleMemberParams.parse(
        req.params,
      );

      const space = await getSpaceHydrated(spaceId);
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

      const { permissions: actorPermissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageRoles"],
      });

      const actorIsOwner = BigInt(space.ownerId) === BigInt(user.id);
      const actorIsAdmin =
        (actorPermissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      const targetMember = await getMember(space.id, userId);
      if (!targetMember)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      if (BigInt(roleId) === BigInt(space.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Cannot remove @everyone role",
        );

      const role = await db.query.rolesTable.findFirst({
        where: and(
          eq(rolesTable.id, BigInt(roleId)),
          eq(rolesTable.spaceId, BigInt(space.id)),
        ),
      });
      if (!role)
        throw new HttpException(HttpStatusCode.NotFound, "Role not found");

      assertNotBotRole(role);

      if (!actorIsOwner && !actorIsAdmin) {
        const [actorRoles, targetRoles] = await Promise.all([
          getMemberRoles(space.id, user.id),
          getMemberRoles(space.id, userId),
        ]);

        const actorTop = topPos(actorRoles);
        const targetTop = topPos(targetRoles);

        if (actorTop <= targetTop) {
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents modifying this member",
          );
        }

        if (actorTop <= role.position) {
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents removing this role",
          );
        }
      }

      await db
        .delete(spaceMemberRolesTable)
        .where(
          and(
            eq(spaceMemberRolesTable.spaceId, BigInt(space.id)),
            eq(spaceMemberRolesTable.userId, BigInt(userId)),
            eq(spaceMemberRolesTable.roleId, BigInt(role.id)),
          ),
        )
        .execute();

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.role_remove",
        targetId: userId,
        metadata: { roleId: role.id, roleName: role.name },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json({
        success: true,
      });

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(space.id),
        },
        {
          label: "event:SpaceMemberRoleRemove",
          run: () =>
            emitEvent({
              event: "SpaceMemberRoleRemove",
              space_id: space.id,
              data: {
                spaceId,
                userId,
                roleId: role.id,
              },
            }),
        },
        {
          label: "cache:invalidate:spaceHydrated",
          run: () => invalidateCache("spaceHydrated", space.id),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
        },
        {
          label: "cache:invalidate:memberRoles",
          run: () => invalidateCache("memberRoles", spaceId),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async getBans(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateMembersGetAllParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["BanMembers"],
      });

      const bans = await execNormalizedMany(
        db.query.spaceBansTable.findMany({
          with: {
            user: { columns: publicUserColumns },
            bannedBy: { columns: publicUserColumns },
          },
          where: eq(spaceBansTable.spaceId, BigInt(spaceId)),
        }),
      );

      res.status(HttpStatusCode.Success).json(bans);
    } catch (err) {
      next(err);
    }
  }

  static async getBan(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["BanMembers"],
      });

      const ban = await execNormalized(
        db.query.spaceBansTable.findFirst({
          with: {
            user: { columns: publicUserColumns },
            bannedBy: { columns: publicUserColumns },
          },
          where: and(
            eq(spaceBansTable.spaceId, BigInt(spaceId)),
            eq(spaceBansTable.userId, BigInt(userId)),
          ),
        }),
      );

      if (!ban)
        throw new HttpException(HttpStatusCode.NotFound, "Ban not found");

      res.status(HttpStatusCode.Success).json(ban);
    } catch (err) {
      next(err);
    }
  }

  static async kick(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const member = await getMember(space.id, userId || user.id);
      if (!member)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      if (BigInt(member.userId) === BigInt(space.ownerId))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Cannot kick the space owner",
        );

      const { permissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["KickMembers"],
      });

      const isAdmin =
        (permissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      if (!isAdmin) {
        const actorRoles = await getMemberRoles(space.id, user.id);
        const targetRoles = await getMemberRoles(space.id, member.userId);

        const actorTop = topPos(actorRoles);
        const targetTop = topPos(targetRoles);

        if (actorTop <= targetTop)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents kicking this member",
          );
      }

      const wasBot = await removeBotRole(space.id, member.userId);

      await db
        .delete(spaceMembersTable)
        .where(
          and(
            eq(spaceMembersTable.spaceId, BigInt(space.id)),
            eq(spaceMembersTable.userId, BigInt(member.userId)),
          ),
        )
        .execute();

      await deleteCache("memberRoles", `${space.id}:${member.userId}`);
      clearTypingEmojisLater({ spaceId: space.id, userId: member.userId });
      recordMemberLeave(space.id, member.userId, SpaceMemberEventType.Kick);

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.kick",
        targetId: member.userId,
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json({
        spaceId,
        userId: member.userId,
      });

      if (wasBot) announceCommandsUpdate(member.userId, [space.id]);
      fireAndForgetAll([
        {
          label: "voice:kickMemberFromVoice",
          run: () =>
            VoiceRemote.kickMemberFromVoice(
              space.id,
              member.userId,
              "Kicked from space",
            ),
        },
        {
          label: "bridge:spaceMemberRemoved",
          run: () => handleSpaceMemberRemoved(space.id, member.userId, false),
        },
        {
          label: "event:SpaceMemberRemove",
          run: () =>
            emitEvent({
              event: "SpaceMemberRemove",
              space_id: space.id,
              data: {
                spaceId: spaceId,
                userId: member.userId,
                reason: "kicked",
              },
            }),
        },
        {
          label: "event:SpaceDelete",
          run: () =>
            emitEvent({
              event: "SpaceDelete",
              user_id: member.userId,
              data: {
                id: space.id,
                reason: "kicked",
              },
            }),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${member.userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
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

  static async timeout(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);
      const { timeoutUntil } = validateMemberTimeoutBody.parse(req.body);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const member = await getMember(space.id, userId);
      if (!member)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      if (BigInt(member.userId) === BigInt(space.ownerId))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Cannot time out the space owner",
        );

      if (BigInt(member.userId) === BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Cannot time out yourself",
        );

      const nextTimeout = timeoutUntil ? new Date(timeoutUntil) : null;
      if (nextTimeout) {
        const remaining = nextTimeout.getTime() - Date.now();
        if (remaining <= 0)
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "Timeout must end in the future",
          );
        if (remaining > MAX_TIMEOUT_MS)
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "Timeout can be at most 28 days",
          );
      }

      const { permissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ModerateMembers"],
      });

      const everyoneRole = await getEveryoneRole(space.id);
      const targetRoles = await getMemberRoles(space.id, member.userId);
      const targetPermissions = resolveSpacePermissions({
        spaceOwnerId: space.ownerId,
        userId: member.userId,
        everyoneAllow: BigInt(everyoneRole?.allow ?? 0n),
        everyoneDeny: BigInt(everyoneRole?.deny ?? 0n),
        roleAllows: targetRoles.map((role) => BigInt(role.allow)),
        roleDenies: targetRoles.map((role) => BigInt(role.deny ?? 0n)),
      });
      if (targetPermissions.has("Administrator"))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Cannot time out an administrator",
        );

      const isActorOwner = BigInt(user.id) === BigInt(space.ownerId);
      if (!isActorOwner && !permissions.has("Administrator")) {
        const actorRoles = await getMemberRoles(space.id, user.id);
        if (topPos(actorRoles) <= topPos(targetRoles))
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents timing out this member",
          );
      }

      const updated = await applyMemberTimeout({
        spaceId: space.id,
        userId: member.userId,
        previousTimeoutUntil: member.timeoutUntil,
        nextTimeout,
        actorId: user.id,
        audit: {
          action: nextTimeout ? "member.timeout" : "member.timeout_remove",
          reason: auditReason(req),
        },
      });

      res.status(HttpStatusCode.Success).json(updated);
    } catch (err) {
      next(err);
    }
  }

  static async ban(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const member = await getMember(space.id, userId || user.id);
      if (!member)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      if (BigInt(member.userId) === BigInt(space.ownerId))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Cannot ban the space owner",
        );

      const { permissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["BanMembers"],
      });

      const isAdmin =
        (permissions.bits & permissionFlags.Administrator) ===
        permissionFlags.Administrator;

      if (!isAdmin) {
        const actorRoles = await getMemberRoles(space.id, user.id);
        const targetRoles = await getMemberRoles(space.id, member.userId);

        const actorTop = topPos(actorRoles);
        const targetTop = topPos(targetRoles);

        if (actorTop <= targetTop)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Role hierarchy prevents banning this member",
          );
      }

      const { deleteMessageTimeframe, reason } = validateMemberBanBody.parse(
        req.body,
      );

      let deletedMessages: Pick<APIMessage, "id" | "channelId">[] = [];

      const wasBot = await removeBotRole(space.id, member.userId);

      const ban = await db.transaction(async (tx) => {
        await allowLongStatements(tx);

        await tx
          .delete(spaceMembersTable)
          .where(
            and(
              eq(spaceMembersTable.spaceId, BigInt(space.id)),
              eq(spaceMembersTable.userId, BigInt(member.userId)),
            ),
          )
          .execute();

        const ban = await tx
          .insert(spaceBansTable)
          .values({
            spaceId: BigInt(space.id),
            userId: BigInt(member.userId),
            bannedById: BigInt(user.id),
            reason,
          })
          .returning()
          .execute()
          .then((rows) => rows[0]);

        // 0 = do not delete messages, -1 = delete all messages, > 0 = delete messages from the last x seconds
        if (deleteMessageTimeframe === 0) return ban;
        if (deleteMessageTimeframe === -1) {
          const messages = await execNormalizedMany<APIMessage>(
            tx
              .delete(messagesTable)
              .where(
                and(
                  eq(messagesTable.spaceId, BigInt(space.id)),
                  eq(messagesTable.authorId, BigInt(member.userId)),
                ),
              )
              .returning()
              .execute(),
          );

          deletedMessages = messages;

          return ban;
        }

        const deleteBefore = dayjs()
          .subtract(deleteMessageTimeframe, "seconds")
          .toDate();

        const messages = await execNormalizedMany<APIMessage>(
          tx
            .delete(messagesTable)
            .where(
              and(
                eq(messagesTable.spaceId, BigInt(space.id)),
                eq(messagesTable.authorId, BigInt(member.userId)),
                sql`${messagesTable.createdAt} >= ${deleteBefore}`,
              ),
            )
            .returning()
            .execute(),
        );

        deletedMessages = messages;

        return ban;
      });

      await deleteCache("memberRoles", `${space.id}:${member.userId}`);
      clearTypingEmojisLater({ spaceId: space.id, userId: member.userId });
      recordMemberLeave(space.id, member.userId, SpaceMemberEventType.Ban);

      const banResult = {
        ...ban,
        bannedBy: await getUser(ban.bannedById.toString()),
        user: await getUser(ban.userId.toString()),
      };

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.ban",
        targetId: member.userId,
        metadata: {
          deleteMessageTimeframe,
          deletedMessageCount: deletedMessages.length,
        },
        reason: reason || null,
      });

      res.status(HttpStatusCode.Success).json(banResult);

      if (wasBot) announceCommandsUpdate(member.userId, [space.id]);
      fireAndForgetAll([
        {
          label: "voice:kickMemberFromVoice",
          run: () =>
            VoiceRemote.kickMemberFromVoice(
              space.id,
              member.userId,
              "Banned from space",
            ),
        },
        {
          label: "bridge:spaceMemberRemoved",
          run: () => handleSpaceMemberRemoved(space.id, member.userId, true),
        },
        {
          label: "event:SpaceMemberRemove",
          run: () =>
            emitEvent({
              event: "SpaceMemberRemove",
              space_id: space.id,
              data: {
                spaceId,
                userId: member.userId,
                reason: "banned",
              },
            }),
        },
        {
          label: "messages:deleteBulk",
          run: () => announceBulkDelete(space.id, deletedMessages),
        },
        {
          label: "event:SpaceBanAdd",
          run: () =>
            emitEvent({
              event: "SpaceBanAdd",
              space_id: space.id,
              data: banResult,
            }),
        },
        {
          label: "event:SpaceDelete",
          run: () =>
            emitEvent({
              event: "SpaceDelete",
              user_id: member.userId,
              data: {
                id: member.spaceId,
                reason: "banned",
              },
            }),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${member.userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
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

  static async patchVoiceModeration(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;

      const { spaceId, userId } = validateMembersActionParams.parse(req.params);

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const member = await getMember(space.id, userId);
      if (!member)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      const { spaceMute, spaceDeaf, disconnect, channelId } =
        validateMemberVoiceModerationBody.parse(req.body);

      if (spaceMute == null && spaceDeaf == null && !disconnect && !channelId)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "No voice moderation action specified",
        );

      if (channelId) {
        const { permissions } = await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["MoveMembers"],
        });

        const isAdmin =
          (permissions.bits & permissionFlags.Administrator) ===
          permissionFlags.Administrator;

        if (!isAdmin) {
          const actorRoles = await getMemberRoles(space.id, user.id);
          const targetRoles = await getMemberRoles(space.id, member.userId);

          const actorTop = topPos(actorRoles);
          const targetTop = topPos(targetRoles);

          if (actorTop <= targetTop)
            throw new HttpException(
              HttpStatusCode.Forbidden,
              "Role hierarchy prevents moving this member",
            );
        }

        const channel = await getChannel(channelId);
        if (
          !channel ||
          String(channel.spaceId) !== String(space.id) ||
          channel.type !== ChannelType.Voice
        )
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "Invalid voice channel",
          );

        const moved = await VoiceRemote.moveMemberToVoiceChannel(
          space.id,
          userId,
          channelId,
        );

        if (!moved)
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "Unable to move member to that voice channel",
          );

        recordSpaceAudit({
          spaceId: space.id,
          actorId: user.id,
          action: "member.voice_update",
          targetId: userId,
          metadata: { movedToChannelId: channelId },
          reason: auditReason(req),
        });

        res.status(HttpStatusCode.Success).json({
          ...member,
          moved: true,
          channelId,
        });

        fireAndForgetAll([
          {
            label: "cache:delete:spaceMember",
            run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
          },
          {
            label: "cache:invalidate:spaceMembers",
            run: () => invalidateCache("spaceMembers", space.id),
          },
          {
            label: "cache:invalidate:spaceHydrated",
            run: () => invalidateCache("spaceHydrated", spaceId),
          },
        ]);

        return;
      }

      if (disconnect) {
        const { permissions } = await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["MoveMembers"],
        });

        const isAdmin =
          (permissions.bits & permissionFlags.Administrator) ===
          permissionFlags.Administrator;

        if (!isAdmin) {
          const actorRoles = await getMemberRoles(space.id, user.id);
          const targetRoles = await getMemberRoles(space.id, member.userId);

          const actorTop = topPos(actorRoles);
          const targetTop = topPos(targetRoles);

          if (actorTop <= targetTop)
            throw new HttpException(
              HttpStatusCode.Forbidden,
              "Role hierarchy prevents disconnecting this member",
            );
        }

        const kicked = await VoiceRemote.kickMemberFromVoice(space.id, userId);

        if (!kicked)
          throw new HttpException(
            HttpStatusCode.NotFound,
            "Member is not connected to voice",
          );

        recordSpaceAudit({
          spaceId: space.id,
          actorId: user.id,
          action: "member.voice_update",
          targetId: userId,
          metadata: { disconnected: true },
          reason: auditReason(req),
        });

        res.status(HttpStatusCode.Success).json({
          ...member,
          disconnected: true,
        });

        fireAndForgetAll([
          {
            label: "cache:delete:spaceMember",
            run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
          },
          {
            label: "cache:invalidate:spaceMembers",
            run: () => invalidateCache("spaceMembers", space.id),
          },
          {
            label: "cache:invalidate:spaceHydrated",
            run: () => invalidateCache("spaceHydrated", spaceId),
          },
        ]);

        return;
      }

      if (spaceMute != null || spaceDeaf != null) {
        const needed =
          spaceMute != null && spaceDeaf != null
            ? (["MuteMembers", "DeafenMembers"] as const)
            : spaceMute != null
              ? (["MuteMembers"] as const)
              : (["DeafenMembers"] as const);

        const { permissions } = await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: [...needed],
        });

        const isAdmin =
          (permissions.bits & permissionFlags.Administrator) ===
          permissionFlags.Administrator;

        if (!isAdmin) {
          const actorRoles = await getMemberRoles(space.id, user.id);
          const targetRoles = await getMemberRoles(space.id, member.userId);

          const actorTop = topPos(actorRoles);
          const targetTop = topPos(targetRoles);

          if (actorTop <= targetTop)
            throw new HttpException(
              HttpStatusCode.Forbidden,
              "Role hierarchy prevents moderating this member",
            );
        }
      }

      const current = await db.query.voiceModerationTable.findFirst({
        where: and(
          eq(voiceModerationTable.spaceId, BigInt(space.id)),
          eq(voiceModerationTable.userId, BigInt(userId)),
        ),
      });

      if (current) {
        await db
          .update(voiceModerationTable)
          .set({
            spaceMute: spaceMute ?? current.spaceMute,
            spaceDeaf: spaceDeaf ?? current.spaceDeaf,
          })
          .where(
            and(
              eq(voiceModerationTable.spaceId, BigInt(space.id)),
              eq(voiceModerationTable.userId, BigInt(userId)),
            ),
          );
      } else if (spaceMute || spaceDeaf) {
        await db.insert(voiceModerationTable).values({
          spaceId: BigInt(space.id),
          userId: BigInt(userId),
          spaceMute: spaceMute ?? false,
          spaceDeaf: spaceDeaf ?? false,
        });
      }

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "member.voice_update",
        targetId: userId,
        changes: diffAuditChanges(
          {
            spaceMute: current?.spaceMute ?? false,
            spaceDeaf: current?.spaceDeaf ?? false,
          },
          {
            spaceMute: spaceMute ?? current?.spaceMute ?? false,
            spaceDeaf: spaceDeaf ?? current?.spaceDeaf ?? false,
          },
        ),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Success).json(member);

      fireAndForgetAll([
        {
          label: "event:applyMemberVoiceModeration",
          run: () => VoiceRemote.applyMemberVoiceModeration(space.id, userId),
        },
        {
          label: "cache:delete:spaceMember",
          run: () => deleteCache("spaceMember", `${space.id}:${userId}`),
        },
        {
          label: "cache:invalidate:spaceMembers",
          run: () => invalidateCache("spaceMembers", space.id),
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
}
