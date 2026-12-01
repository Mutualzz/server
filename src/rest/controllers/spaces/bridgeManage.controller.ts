import {
  bridgeMinecraftServersTable,
  bridgesTable,
  bridgeTokensTable,
  db,
  minecraftLinksTable,
} from "@mutualzz/database";
import {
  AppBridgePeer,
  BRIDGE_DISABLED_CLOSE_CODE,
  buildPluginConfig,
  customServerName,
  generateBridgeToken,
  MinecraftRemote,
  TOKEN_REVOKED_CLOSE_CODE,
} from "@mutualzz/minecraft";
import { DiscordRemote } from "@mutualzz/bot/bridge/DiscordRemote";
import { PresenceRemote } from "@mutualzz/gateway/Remote";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { Snowflake } from "@mutualzz/util";
import {
  bridgeRotateTokenBody,
  bridgeServerParams,
  bridgeServerUpdateBody,
  bridgeUpdateBody,
} from "@mutualzz/validators";
import { parseOrBadRequest } from "@mutualzz/rest/util/Validation";
import { and, eq, isNull } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  requireBridgeAdmin,
  requireBridgeFromParams,
  serializeBridge,
} from "@mutualzz/rest/util/Bridges.ts";

export default class BridgeManageController {
  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireBridgeFromParams(req);
      await requireBridgeAdmin(req, bridge);
      const body = parseOrBadRequest(bridgeUpdateBody, req.body ?? {});
      const patch: { name?: string; status?: number } = {};
      if (body.name != null) patch.name = body.name;
      if (body.status != null) patch.status = body.status;

      const [updated] = await db
        .update(bridgesTable)
        .set(patch)
        .where(eq(bridgesTable.id, bridge.id))
        .returning();

      const updatedId = updated.id.toString();
      AppBridgePeer.emitBridgeUpdate(updatedId, {
        id: updatedId,
        name: updated.name,
        status: updated.status,
      });
      AppBridgePeer.emitBridgeServersUpdate(updatedId);

      if (patch.status !== undefined) {
        void AppBridgePeer.reloadBridges().then(() => {
          AppBridgePeer.emitBridgeUpdate(updatedId, {
            id: updatedId,
            name: updated.name,
            status: updated.status,
          });
          AppBridgePeer.emitBridgeServersUpdate(updatedId);
        });
        void DiscordRemote.reloadBindings();

        if (updated.status !== 0)
          void MinecraftRemote.disconnectBridgeSessions(
            updatedId,
            BRIDGE_DISABLED_CLOSE_CODE,
            "The bridge is archived",
          );
      }

      res.json(serializeBridge(updated));
    } catch (error) {
      next(error);
    }
  }

  static async updateServer(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireBridgeFromParams(req);
      await requireBridgeAdmin(req, bridge);
      const { serverId } = parseOrBadRequest(bridgeServerParams, req.params);
      const { displayName } = parseOrBadRequest(
        bridgeServerUpdateBody,
        req.body ?? {},
      );

      const existing = await db.query.bridgeMinecraftServersTable.findFirst({
        where: and(
          eq(bridgeMinecraftServersTable.bridgeId, bridge.id),
          eq(bridgeMinecraftServersTable.serverId, serverId),
        ),
      });

      if (!existing) {
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Minecraft server not found on this bridge",
        );
      }

      const [updated] = await db
        .update(bridgeMinecraftServersTable)
        .set({ displayName })
        .where(
          and(
            eq(bridgeMinecraftServersTable.bridgeId, bridge.id),
            eq(bridgeMinecraftServersTable.serverId, serverId),
          ),
        )
        .returning();

      const bridgeId = bridge.id.toString();
      AppBridgePeer.emitBridgeServersUpdate(bridgeId);
      const presenceServerName = customServerName(serverId, displayName);

      const onlinePlayers = await MinecraftRemote.playersForBridge(bridgeId);
      const onlineOnServer = onlinePlayers.filter(
        (player) => player.serverId === serverId,
      );

      for (const player of onlineOnServer) {
        const link = await db.query.minecraftLinksTable.findFirst({
          where: eq(minecraftLinksTable.minecraftUuid, player.uuid),
        });
        if (!link) continue;
        void PresenceRemote.setMinecraftBridgeActivity(link.userId.toString(), {
          bridgeId,
          serverName: presenceServerName,
        }).catch(() => null);
      }

      res.json({
        id: updated.id.toString(),
        serverId: updated.serverId,
        displayName: updated.displayName,
        lastSeenAt: updated.lastSeenAt,
      });
    } catch (error) {
      next(error);
    }
  }

  static async rotateToken(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireBridgeFromParams(req);
      await requireBridgeAdmin(req, bridge);

      await db
        .update(bridgeTokensTable)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(bridgeTokensTable.bridgeId, bridge.id),
            isNull(bridgeTokensTable.revokedAt),
          ),
        );

      const token = generateBridgeToken();
      await db.insert(bridgeTokensTable).values({
        id: BigInt(Snowflake.generate()),
        bridgeId: bridge.id,
        tokenHash: token.tokenHash,
        tokenPrefix: token.tokenPrefix,
        name: "default",
      });

      const { serverId } = parseOrBadRequest(
        bridgeRotateTokenBody,
        req.body ?? {},
      );

      res.json({
        token: token.plaintext,
        pluginConfig: buildPluginConfig(token.plaintext, serverId || undefined),
      });

      void MinecraftRemote.disconnectBridgeSessions(
        bridge.id.toString(),
        TOKEN_REVOKED_CLOSE_CODE,
        "The bridge token was replaced",
      );
      AppBridgePeer.emitBridgeServersUpdate(bridge.id.toString());
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireBridgeFromParams(req);
      await requireBridgeAdmin(req, bridge);

      await db.delete(bridgesTable).where(eq(bridgesTable.id, bridge.id));
      AppBridgePeer.emitBridgeServersUpdate(bridge.id.toString(), {
        deleted: true,
      });
      void MinecraftRemote.disconnectBridgeSessions(
        bridge.id.toString(),
        BRIDGE_DISABLED_CLOSE_CODE,
        "The bridge was deleted",
      );

      void DiscordRemote.reloadBindings();
      void AppBridgePeer.reloadBridges();

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }
}
