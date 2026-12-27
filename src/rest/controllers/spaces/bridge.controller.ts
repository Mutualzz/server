import {
  bridgeMembersTable,
  bridgeMinecraftServersTable,
  bridgesTable,
  bridgeTokensTable,
  db,
  minecraftLinksTable,
  spaceMembersTable,
  usersTable,
} from "@mutualzz/database";
import {
  AppBridgePeer,
  buildPluginConfig,
  generateBridgeToken,
  MinecraftRemote,
  userCanManageBridge,
} from "@mutualzz/minecraft";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getSpace, requireSpacePermissions, Snowflake } from "@mutualzz/util";
import { auditReason, recordSpaceAudit } from "@mutualzz/util/spaceAuditLog";
import type { SpaceAuditLogAction } from "@mutualzz/types";
import {
  bridgeCreateBody,
  bridgeMembersListQuery,
  bridgeSpaceParams,
} from "@mutualzz/validators";
import { parseOrBadRequest } from "@mutualzz/rest/util/Validation";
import { and, desc, eq, ilike, notExists, or } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  requireBridgeAdmin,
  requireBridgeFromParams,
  requireBridgePermission,
  requireSpaceBridge,
  serializeBridge,
} from "@mutualzz/rest/util/Bridges.ts";
import { BridgesDetailHandler } from "@mutualzz/rest/util/BridgeDetail.ts";
import BridgeBindingsController from "@mutualzz/rest/controllers/spaces/bridgeBindings.controller.ts";
import BridgeManageController from "@mutualzz/rest/controllers/spaces/bridgeManage.controller.ts";

const auditBridgeChange = async (
  req: Request,
  res: Response,
  action: SpaceAuditLogAction,
  change: string | null,
  run: () => Promise<unknown>,
) => {
  await run();
  if (res.statusCode >= 400) return;
  recordSpaceAudit({
    spaceId: String(req.params.spaceId),
    actorId: req.user.id,
    action,
    metadata: change ? { change } : {},
    reason: auditReason(req),
  });
};

export default class SpaceBridgeController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgePermission(
        req,
        bridge,
        "ManageMinecraftBridge",
        "BanMinecraftPlayers",
      );
      const role = (await userCanManageBridge(req.user.id, bridge))
        ? "admin"
        : "member";
      return BridgesDetailHandler.get(req, res, next, bridge, role);
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = parseOrBadRequest(bridgeSpaceParams, req.params);
      const body = parseOrBadRequest(bridgeCreateBody, req.body ?? {});
      const space = await getSpace(spaceId);
      if (!space) {
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");
      }

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace"],
      });

      const existing = await db.query.bridgesTable.findFirst({
        where: eq(bridgesTable.spaceId, BigInt(spaceId)),
      });
      if (existing) {
        throw new HttpException(
          HttpStatusCode.Conflict,
          "This space already has a Minecraft bridge",
        );
      }

      const name = body.name ?? `${space.name} Bridge`.trim().slice(0, 64);
      const serverId = body.serverId ?? "";

      const bridgeId = BigInt(Snowflake.generate());
      const [bridge] = await db
        .insert(bridgesTable)
        .values({
          id: bridgeId,
          spaceId: BigInt(spaceId),
          createdById: BigInt(user.id),
          name,
        })
        .returning();

      if (serverId) {
        await db.insert(bridgeMinecraftServersTable).values({
          id: BigInt(Snowflake.generate()),
          bridgeId,
          serverId,
          displayName: body.displayName || serverId,
        });
      }

      const token = generateBridgeToken();
      await db.insert(bridgeTokensTable).values({
        id: BigInt(Snowflake.generate()),
        bridgeId,
        tokenHash: token.tokenHash,
        tokenPrefix: token.tokenPrefix,
        name: "default",
      });

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "bridge.create",
        targetId: bridge.id,
        metadata: { name, serverId: serverId || null },
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Created).json({
        ...serializeBridge(bridge, { role: "admin" as const }),
        token: token.plaintext,
        pluginConfig: buildPluginConfig(token.plaintext, serverId || undefined),
      });

      void AppBridgePeer.reloadBridges().then(() =>
        AppBridgePeer.emitBridgeServersUpdate(bridge.id.toString(), {
          created: true,
        }),
      );
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.update", "settings", () =>
        BridgeManageController.update(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async updateServer(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.update", "server", () =>
        BridgeManageController.updateServer(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async rotateToken(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.token_rotate", null, () =>
        BridgeManageController.rotateToken(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async bindDiscord(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.update", "discord_bind", () =>
        BridgeBindingsController.bindDiscord(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async unbindDiscord(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(
        req,
        res,
        "bridge.update",
        "discord_unbind",
        () => BridgeBindingsController.unbindDiscord(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async bindVoice(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.update", "voice_bind", () =>
        BridgeBindingsController.bindVoice(req, res, next, bridge),
      );
    } catch (error) {
      next(error);
    }
  }

  static async unbindVoice(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.update", "voice_unbind", () =>
        BridgeBindingsController.unbindVoice(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }

  static async listMembers(
    req: Request,
    res: Response,
    next: NextFunction,
    bridgeOverride?: typeof bridgesTable.$inferSelect,
  ) {
    try {
      const bridge = bridgeOverride ?? (await requireBridgeFromParams(req));
      await requireBridgePermission(
        req,
        bridge,
        "ManageMinecraftBridge",
        "BanMinecraftPlayers",
      );
      const { limit, offset, q } = bridgeMembersListQuery.parse(req.query);

      const pattern = q
        ? `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
        : null;

      const rows = await db
        .select({
          userId: bridgeMembersTable.userId,
          joinedAt: bridgeMembersTable.joinedAt,
          username: usersTable.username,
          globalName: usersTable.globalName,
          avatar: usersTable.avatar,
          minecraftUuid: minecraftLinksTable.minecraftUuid,
          minecraftName: minecraftLinksTable.minecraftName,
        })
        .from(bridgeMembersTable)
        .innerJoin(usersTable, eq(usersTable.id, bridgeMembersTable.userId))
        .leftJoin(
          minecraftLinksTable,
          eq(minecraftLinksTable.userId, bridgeMembersTable.userId),
        )
        .where(
          and(
            eq(bridgeMembersTable.bridgeId, bridge.id),
            notExists(
              db
                .select({ userId: spaceMembersTable.userId })
                .from(spaceMembersTable)
                .where(
                  and(
                    eq(spaceMembersTable.spaceId, bridge.spaceId),
                    eq(spaceMembersTable.userId, bridgeMembersTable.userId),
                  ),
                ),
            ),
            pattern
              ? or(
                  ilike(usersTable.username, pattern),
                  ilike(usersTable.globalName, pattern),
                  ilike(minecraftLinksTable.minecraftName, pattern),
                )
              : undefined,
          ),
        )
        .orderBy(
          desc(bridgeMembersTable.joinedAt),
          desc(bridgeMembersTable.userId),
        )
        .limit(limit + 1)
        .offset(offset);

      const onlinePlayers = await MinecraftRemote.playersForBridge(
        bridge.id.toString(),
      );
      const onlineUuids = new Set(
        onlinePlayers.map((player) =>
          player.uuid.toLowerCase().replace(/-/g, ""),
        ),
      );

      res.json({
        members: rows.slice(0, limit).map((row) => ({
          userId: row.userId.toString(),
          role: "member" as const,
          username: row.username,
          globalName: row.globalName,
          avatar: row.avatar,
          joinedAt: row.joinedAt,
          online: Boolean(
            row.minecraftUuid &&
            onlineUuids.has(row.minecraftUuid.toLowerCase().replace(/-/g, "")),
          ),
          minecraftUuid: row.minecraftUuid,
          minecraftName: row.minecraftName,
        })),
        hasMore: rows.length > limit,
      });
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgeAdmin(req, bridge);
      req.params.bridgeId = bridge.id.toString();
      return auditBridgeChange(req, res, "bridge.delete", null, () =>
        BridgeManageController.delete(req, res, next),
      );
    } catch (error) {
      next(error);
    }
  }
}
