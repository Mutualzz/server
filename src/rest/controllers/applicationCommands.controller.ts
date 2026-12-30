import { permissionFlagsMask } from "@mutualzz/bitfield";
import {
  applicationBotsTable,
  applicationCommandsTable,
  db,
} from "@mutualzz/database";
import {
  type APIApplicationCommand,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { getMember, Snowflake } from "@mutualzz/util";
import {
  listChannelCommands,
  toAPICommand,
} from "@mutualzz/util/applicationCommands";
import { requestChoices } from "@mutualzz/util/commandAutocomplete";
import { resolveCommandEmojis } from "@mutualzz/util/commandEmojis";
import {
  announceCommandsUpdate,
  announceUserCommandsUpdate,
} from "@mutualzz/util/commandUpdates";
import { runCommand } from "@mutualzz/util/interactions";
import {
  validateApplicationCommands,
  validateApplicationParams,
  validateAutocompleteCreate,
  validateChannelParamsGet,
  validateCommandListQuery,
  validateInteractionCreate,
  validateSpaceParam,
} from "@mutualzz/validators";
import { and, asc, eq, isNull, not, or, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { isDeepStrictEqual } from "node:util";

type SavedCommand = typeof applicationCommandsTable.$inferSelect;

const byId = (commands: SavedCommand[]) =>
  new Map(
    commands.map((command) => {
      const {
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...content
      } = command;
      return [String(command.id), content];
    }),
  );

interface CommandScope {
  applicationId: bigint;
  spaceId: bigint | null;
}

const getCommandScope = async (req: Request): Promise<CommandScope> => {
  const { applicationId } = validateApplicationParams.parse(req.params);
  if (String(req.user.id) !== applicationId)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Only the bot itself can manage its commands",
    );

  if (req.params.spaceId === undefined)
    return { applicationId: BigInt(applicationId), spaceId: null };

  const { spaceId } = validateSpaceParam.parse(req.params);
  if (!(await getMember(spaceId, applicationId, true)))
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  return { applicationId: BigInt(applicationId), spaceId: BigInt(spaceId) };
};

const checkInstallPlaces = async (
  { applicationId, spaceId }: CommandScope,
  commands: Pick<
    APIApplicationCommand,
    "name" | "integrationTypes" | "contexts"
  >[],
) => {
  const limited = commands.filter(
    ({ integrationTypes, contexts }) => integrationTypes || contexts,
  );
  if (limited.length === 0) return;

  if (spaceId !== null)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Commands for one space can't have integrationTypes or contexts",
    );

  const bot = await db.query.applicationBotsTable.findFirst({
    columns: { integrationTypes: true },
    where: eq(applicationBotsTable.applicationId, applicationId),
  });
  const refused = limited.find(({ integrationTypes }) =>
    integrationTypes?.some((type) => !bot?.integrationTypes.includes(type)),
  );
  if (refused)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `${refused.name} uses an integration type that's turned off for your app`,
    );
};

const isInScope = ({ applicationId, spaceId }: CommandScope) =>
  and(
    eq(applicationCommandsTable.applicationId, applicationId),
    spaceId === null
      ? isNull(applicationCommandsTable.spaceId)
      : eq(applicationCommandsTable.spaceId, spaceId),
  );

export default class ApplicationCommandsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const scope = await getCommandScope(req);

      const commands = await db.query.applicationCommandsTable.findMany({
        where: isInScope(scope),
        orderBy: [
          asc(applicationCommandsTable.type),
          asc(applicationCommandsTable.name),
        ],
      });

      res.status(HttpStatusCode.Success).json(commands.map(toAPICommand));
    } catch (error) {
      next(error);
    }
  }

  static async listForChannel(req: Request, res: Response, next: NextFunction) {
    try {
      const { channelId } = validateChannelParamsGet.parse(req.params);
      const { locale } = validateCommandListQuery.parse(req.query);

      res
        .status(HttpStatusCode.Success)
        .json(await listChannelCommands(channelId, req.user.id, locale));
    } catch (error) {
      next(error);
    }
  }

  static async requestChoices(req: Request, res: Response, next: NextFunction) {
    try {
      const { channelId } = validateChannelParamsGet.parse(req.params);
      const request = validateAutocompleteCreate.parse(req.body);

      const id = await requestChoices({
        user: req.user,
        channelId,
        ...request,
      });

      res.status(HttpStatusCode.Created).json({ id });
    } catch (error) {
      next(error);
    }
  }

  static async run(req: Request, res: Response, next: NextFunction) {
    try {
      const { channelId } = validateChannelParamsGet.parse(req.params);
      const run = validateInteractionCreate.parse(req.body);

      const id = await runCommand({
        user: req.user,
        channelId,
        ...run,
        files: Array.isArray(req.files) ? req.files : [],
      });

      res.status(HttpStatusCode.Created).json({ id });
    } catch (error) {
      next(error);
    }
  }

  static async replace(req: Request, res: Response, next: NextFunction) {
    try {
      const scope = await getCommandScope(req);
      const commands = await resolveCommandEmojis(
        validateApplicationCommands.parse(req.body),
        String(req.user.id),
      );
      await checkInstallPlaces(scope, commands);

      const isKept = or(
        ...commands.map(({ type, name }) =>
          and(
            eq(applicationCommandsTable.type, type),
            eq(applicationCommandsTable.name, name),
          ),
        ),
      );

      const { previous, saved } = await db.transaction(async (tx) => {
        const previous = await tx
          .select()
          .from(applicationCommandsTable)
          .where(isInScope(scope));
        await tx
          .delete(applicationCommandsTable)
          .where(and(isInScope(scope), isKept && not(isKept)));
        if (commands.length === 0) return { previous, saved: [] };

        const saved = await tx
          .insert(applicationCommandsTable)
          .values(
            commands.map((command) => ({
              id: BigInt(Snowflake.generate()),
              ...scope,
              type: command.type,
              name: command.name,
              nameLocalizations: command.nameLocalizations ?? {},
              description: command.description,
              descriptionLocalizations: command.descriptionLocalizations ?? {},
              options: command.options,
              defaultPermissions:
                BigInt(command.defaultPermissions) & permissionFlagsMask,
              nsfw: command.nsfw,
              confirm: command.confirm,
              cooldown: command.cooldown,
              integrationTypes: command.integrationTypes,
              contexts: command.contexts,
            })),
          )
          .onConflictDoUpdate({
            target: [
              applicationCommandsTable.applicationId,
              applicationCommandsTable.spaceId,
              applicationCommandsTable.type,
              applicationCommandsTable.name,
            ],
            set: {
              nameLocalizations: sql`excluded."nameLocalizations"`,
              description: sql`excluded."description"`,
              descriptionLocalizations: sql`excluded."descriptionLocalizations"`,
              options: sql`excluded."options"`,
              defaultPermissions: sql`excluded."defaultPermissions"`,
              nsfw: sql`excluded."nsfw"`,
              confirm: sql`excluded."confirm"`,
              integrationTypes: sql`excluded."integrationTypes"`,
              contexts: sql`excluded."contexts"`,
              cooldown: sql`excluded."cooldown"`,
              updatedAt: new Date(),
            },
          })
          .returning();
        return { previous, saved };
      });

      if (!isDeepStrictEqual(byId(previous), byId(saved))) {
        const applicationId = String(scope.applicationId);
        if (scope.spaceId === null) {
          announceCommandsUpdate(applicationId);
          announceUserCommandsUpdate(applicationId);
        } else announceCommandsUpdate(applicationId, [String(scope.spaceId)]);
      }

      res.status(HttpStatusCode.Success).json(saved.map(toAPICommand));
    } catch (error) {
      next(error);
    }
  }
}
