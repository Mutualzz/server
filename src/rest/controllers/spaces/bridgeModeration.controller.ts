import {
  bridgeBansTable,
  db,
  minecraftLinksTable,
  usersTable,
} from "@mutualzz/database";
import {
  AppBridgePeer,
  deleteBanIfFullyLifted,
  markBanApplied,
  markBanRemoved,
  MinecraftRemote,
  removeMember,
} from "@mutualzz/minecraft";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { Snowflake } from "@mutualzz/util";
import { recordSpaceAudit } from "@mutualzz/util/spaceAuditLog";
import {
  bridgeInventoryParams,
  bridgeModerationBody,
} from "@mutualzz/validators";
import { parseOrBadRequest } from "@mutualzz/rest/util/Validation";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  requireBridgePermission,
  requireOutranksPlayer,
  requireSpaceBridge,
} from "@mutualzz/rest/util/Bridges.ts";

export default class SpaceBridgeModerationController {
  static async kickPlayer(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgePermission(req, bridge, "KickMinecraftPlayers");
      const { minecraftUuid } = parseOrBadRequest(
        bridgeInventoryParams,
        req.params,
      );
      await requireOutranksPlayer(
        req,
        bridge,
        minecraftUuid,
        "KickMinecraftPlayers",
      );
      const { reason } = parseOrBadRequest(
        bridgeModerationBody,
        req.body ?? {},
      );

      const bridgeId = bridge.id.toString();
      const onlinePlayers = await MinecraftRemote.playersForBridge(bridgeId);
      const online = onlinePlayers.find(
        (player) => player.uuid.toLowerCase() === minecraftUuid,
      );
      if (!online) {
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Player is not online",
        );
      }

      const results = await MinecraftRemote.moderateOnServers(
        bridgeId,
        [online.serverId],
        "kick",
        { uuid: online.uuid, name: online.name, reason },
      );
      recordSpaceAudit({
        spaceId: String(req.params.spaceId),
        actorId: req.user.id,
        action: "bridge.player_kick",
        targetId: minecraftUuid,
        metadata: { minecraftName: online.name },
        reason: reason ?? null,
      });
      res.json({ results });
    } catch (error) {
      next(error);
    }
  }

  static async banPlayer(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgePermission(req, bridge, "BanMinecraftPlayers");
      const { minecraftUuid } = parseOrBadRequest(
        bridgeInventoryParams,
        req.params,
      );
      await requireOutranksPlayer(
        req,
        bridge,
        minecraftUuid,
        "BanMinecraftPlayers",
      );
      const { reason } = parseOrBadRequest(
        bridgeModerationBody,
        req.body ?? {},
      );

      const bridgeId = bridge.id.toString();
      const name = await MinecraftRemote.resolvePlayerName(
        bridgeId,
        minecraftUuid,
      );
      if (!name) {
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Unknown player. They need to have joined a server on this bridge first.",
        );
      }

      const bannedById = BigInt(req.user.id);
      const [ban] = await db
        .insert(bridgeBansTable)
        .values({
          id: BigInt(Snowflake.generate()),
          bridgeId: bridge.id,
          minecraftUuid,
          minecraftName: name,
          reason: reason ?? null,
          bannedById,
        })
        .onConflictDoUpdate({
          target: [bridgeBansTable.bridgeId, bridgeBansTable.minecraftUuid],
          set: {
            minecraftName: name,
            reason: reason ?? null,
            bannedById,
            createdAt: new Date(),
            liftedAt: null,
          },
        })
        .returning({ id: bridgeBansTable.id });

      const link = await db.query.minecraftLinksTable.findFirst({
        where: eq(minecraftLinksTable.minecraftUuid, minecraftUuid),
        columns: { userId: true },
      });
      if (link) await removeMember(bridge.id, link.userId);

      const results = await MinecraftRemote.moderateOnServers(
        bridgeId,
        "all",
        "ban",
        {
          uuid: minecraftUuid,
          name,
          reason,
        },
      );

      await markBanApplied(
        ban.id,
        results.filter((result) => result.ok).map((result) => result.serverId),
      );
      AppBridgePeer.emitBridgeServersUpdate(bridgeId, { bans: true });
      recordSpaceAudit({
        spaceId: String(req.params.spaceId),
        actorId: req.user.id,
        action: "bridge.player_ban",
        targetId: minecraftUuid,
        metadata: { minecraftName: name },
        reason: reason ?? null,
      });
      res.json({ results });
    } catch (error) {
      next(error);
    }
  }

  static async unbanPlayer(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgePermission(req, bridge, "BanMinecraftPlayers");
      const { minecraftUuid } = parseOrBadRequest(
        bridgeInventoryParams,
        req.params,
      );

      const [lifted] = await db
        .update(bridgeBansTable)
        .set({ liftedAt: new Date() })
        .where(
          and(
            eq(bridgeBansTable.bridgeId, bridge.id),
            eq(bridgeBansTable.minecraftUuid, minecraftUuid),
            isNull(bridgeBansTable.liftedAt),
          ),
        )
        .returning({
          id: bridgeBansTable.id,
          minecraftName: bridgeBansTable.minecraftName,
        });

      if (!lifted) {
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Player is not banned",
        );
      }

      const results = await MinecraftRemote.moderateOnServers(
        bridge.id.toString(),
        "all",
        "unban",
        { uuid: minecraftUuid, name: lifted.minecraftName },
      );
      await markBanRemoved(
        lifted.id,
        results.filter((result) => result.ok).map((result) => result.serverId),
      );
      await deleteBanIfFullyLifted(lifted.id);
      AppBridgePeer.emitBridgeServersUpdate(bridge.id.toString(), {
        bans: true,
      });

      recordSpaceAudit({
        spaceId: String(req.params.spaceId),
        actorId: req.user.id,
        action: "bridge.player_unban",
        targetId: minecraftUuid,
        metadata: { minecraftName: lifted.minecraftName },
      });

      res.json({ results });
    } catch (error) {
      next(error);
    }
  }

  static async listBans(req: Request, res: Response, next: NextFunction) {
    try {
      const bridge = await requireSpaceBridge(String(req.params.spaceId));
      await requireBridgePermission(req, bridge, "BanMinecraftPlayers");

      const rows = await db
        .select({
          minecraftUuid: bridgeBansTable.minecraftUuid,
          minecraftName: bridgeBansTable.minecraftName,
          reason: bridgeBansTable.reason,
          createdAt: bridgeBansTable.createdAt,
          bannedById: usersTable.id,
          bannedByUsername: usersTable.username,
          bannedByGlobalName: usersTable.globalName,
        })
        .from(bridgeBansTable)
        .leftJoin(usersTable, eq(usersTable.id, bridgeBansTable.bannedById))
        .where(
          and(
            eq(bridgeBansTable.bridgeId, bridge.id),
            isNull(bridgeBansTable.liftedAt),
          ),
        )
        .orderBy(desc(bridgeBansTable.createdAt))
        .limit(200);

      res.json({
        bans: rows.map((row) => ({
          minecraftUuid: row.minecraftUuid,
          minecraftName: row.minecraftName,
          reason: row.reason,
          createdAt: row.createdAt,
          bannedBy: row.bannedById
            ? {
                id: row.bannedById.toString(),
                username: row.bannedByUsername,
                globalName: row.bannedByGlobalName,
              }
            : null,
        })),
      });
    } catch (error) {
      next(error);
    }
  }
}
