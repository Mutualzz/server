import { localizeCommand } from "@mutualzz/util/commandLocalizations";
import {
  applicationBotFlags,
  BitField,
  permissionFlags,
  permissionFlagsMask,
} from "@mutualzz/bitfield";
import { applicationBotsTable, db, spaceBansTable } from "@mutualzz/database";
import { assertNoPermissionEscalation } from "@mutualzz/rest/util";
import {
  type APIApplicationInstall,
  type APICommandPermissions,
  type APISpaceBotCommands,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  getMember,
  getSpace,
  getUser,
  requireSpacePermissions,
} from "@mutualzz/util";
import {
  loadSpaceCommands,
  toAPICommand,
} from "@mutualzz/util/applicationCommands";
import {
  keepExistingTargets,
  loadCommandPermissions,
  replaceCommandPermissions,
} from "@mutualzz/util/commandPermissionRules";
import { announceCommandsUpdate } from "@mutualzz/util/commandUpdates";
import { isBotAccount } from "@mutualzz/util/bots";
import { addBotToSpace } from "@mutualzz/util/botInstall";
import { canSeeNsfw, isNsfwSpace } from "@mutualzz/util/nsfw";
import { auditReason, recordSpaceAudit } from "@mutualzz/util/spaceAuditLog";
import {
  validateApplicationParams,
  validateCommandPermissions,
  validateSpaceBotAdd,
  validateSpaceBotCommandParams,
  validateCommandListQuery,
  validateSpaceBotParams,
  validateSpaceParam,
} from "@mutualzz/validators";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const loadInstallableBot = async (applicationId: string, userId: string) => {
  const bot = await db.query.applicationBotsTable.findFirst({
    where: eq(applicationBotsTable.applicationId, BigInt(applicationId)),
    with: { application: true },
  });
  const botUser = bot ? await getUser(applicationId) : null;

  const isPublic =
    bot && BitField.fromBits(applicationBotFlags, bot.flags).has("Public");
  const isOwner = bot?.application.ownerId === BigInt(userId);

  if (!bot || !botUser || (!isPublic && !isOwner))
    throw new HttpException(HttpStatusCode.NotFound, "Bot not found");

  return { bot, botUser };
};

const requireSpaceBot = async (spaceId: string, applicationId: string) => {
  const [botUser, member] = await Promise.all([
    getUser(applicationId),
    getMember(spaceId, applicationId),
  ]);
  if (!botUser || !isBotAccount(botUser) || !member)
    throw new HttpException(HttpStatusCode.NotFound, "Bot not found");
  return botUser;
};

export default class SpaceBotsController {
  static async getCommands(req: Request, res: Response, next: NextFunction) {
    try {
      const { spaceId, applicationId } = validateSpaceBotParams.parse(
        req.params,
      );
      await requireSpacePermissions({
        spaceId,
        userId: req.user.id,
        needed: ["ManageSpace"],
      });
      await requireSpaceBot(spaceId, applicationId);

      const { locale } = validateCommandListQuery.parse(req.query);
      const [commands, rules] = await Promise.all([
        loadSpaceCommands(spaceId, applicationId),
        loadCommandPermissions(spaceId, applicationId),
      ]);
      const existing = new Set(
        await keepExistingTargets(
          spaceId,
          (rules.get(applicationId) ?? []).flatMap(
            ({ permissions }) => permissions,
          ),
        ),
      );

      const result: APISpaceBotCommands = {
        commands: commands.map((command) =>
          localizeCommand(toAPICommand(command), locale),
        ),
        permissions: (rules.get(applicationId) ?? []).map(
          ({ commandId, permissions }) => ({
            commandId,
            permissions: permissions.filter((permission) =>
              existing.has(permission),
            ),
          }),
        ),
      };
      res.status(HttpStatusCode.Success).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async updateCommandPermissions(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const {
        spaceId,
        applicationId,
        commandId = null,
      } = validateSpaceBotCommandParams.parse(req.params);
      const { permissions } = validateCommandPermissions.parse(req.body);

      const { space, permissions: actorPermissions } =
        await requireSpacePermissions({
          spaceId,
          userId: req.user.id,
          needed: ["ManageSpace"],
        });
      const botUser = await requireSpaceBot(spaceId, applicationId);

      const command = commandId
        ? (await loadSpaceCommands(spaceId, applicationId)).find(
            ({ id }) => id === BigInt(commandId),
          )
        : null;
      if (commandId && !command)
        throw new HttpException(HttpStatusCode.NotFound, "Command not found");

      if (command)
        assertNoPermissionEscalation(
          String(space.ownerId) === String(req.user.id),
          (actorPermissions.bits & permissionFlags.Administrator) !== 0n,
          actorPermissions.bits,
          command.defaultPermissions,
        );

      const existing = await keepExistingTargets(spaceId, permissions);
      if (existing.length !== permissions.length)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Some roles, members or channels aren't in this space",
        );

      await replaceCommandPermissions(
        spaceId,
        applicationId,
        commandId,
        permissions,
      );
      announceCommandsUpdate(applicationId, [spaceId]);

      recordSpaceAudit({
        spaceId,
        actorId: req.user.id,
        action: "bot.permissions_update",
        targetId: applicationId,
        metadata: {
          name: botUser.globalName ?? botUser.username,
          ...(command && {
            commandName: command.name,
            commandType: command.type,
          }),
        },
        reason: auditReason(req),
      });

      const result: APICommandPermissions = { commandId, permissions };
      res.status(HttpStatusCode.Success).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async getInstall(req: Request, res: Response, next: NextFunction) {
    try {
      const { applicationId } = validateApplicationParams.parse(req.params);
      const { bot, botUser } = await loadInstallableBot(
        applicationId,
        req.user.id,
      );

      const install: APIApplicationInstall = {
        application: {
          id: applicationId,
          name: bot.application.name,
          icon: bot.application.icon,
        },
        bot: botUser,
        flags: bot.flags.toString(),
        defaultPermissions: bot.defaultPermissions.toString(),
      };

      res.status(HttpStatusCode.Success).json(install);
    } catch (error) {
      next(error);
    }
  }

  static async add(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParam.parse(req.params);
      const { applicationId, permissions } = validateSpaceBotAdd.parse(
        req.body,
      );

      const { permissions: actorPermissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace"],
      });

      const space = await getSpace(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const { botUser } = await loadInstallableBot(applicationId, user.id);

      const ban = await db.query.spaceBansTable.findFirst({
        columns: { userId: true },
        where: and(
          eq(spaceBansTable.spaceId, BigInt(spaceId)),
          eq(spaceBansTable.userId, BigInt(applicationId)),
        ),
      });
      if (ban)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This bot is banned from this space",
        );

      if (isNsfwSpace(space) && !(await canSeeNsfw(applicationId)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This bot can't join NSFW spaces, because its owner isn't age-verified",
        );

      const granted = BigInt(permissions) & permissionFlagsMask;

      assertNoPermissionEscalation(
        String(space.ownerId) === String(user.id),
        (actorPermissions.bits & permissionFlags.Administrator) !== 0n,
        actorPermissions.bits,
        granted,
      );

      const { member, role } = await addBotToSpace(spaceId, botUser, granted);

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "bot.add",
        targetId: applicationId,
        metadata: { name: role.name, roleId: role.id },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Created).json({ member, role });
    } catch (error) {
      next(error);
    }
  }
}
