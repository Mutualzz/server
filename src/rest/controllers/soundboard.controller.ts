import type { NextFunction, Request, Response } from "express";
import {
  ExpressionType,
  HttpException,
  HttpStatusCode,
  type APIExpression,
  type VoiceChannelEffectSendPayload,
} from "@mutualzz/types";
import {
  validateSendSoundboardSoundBody,
  validateSoundboardSoundsQuery,
  validateSoundboardTopQuery,
  validateChannelParamsGet,
} from "@mutualzz/validators";
import { db, expressionsTable } from "@mutualzz/database";
import {
  emitEvent,
  execNormalized,
  execNormalizedMany,
  getChannel,
  redis,
  requireChannelPermissions,
  requireSpacePermissions,
} from "@mutualzz/util";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { logger } from "../Logger";
import { VoiceStateRedis } from "@mutualzz/gateway/voice/VoiceState.redis.ts";

const TOP_SOUNDS_TTL_SECONDS = 60 * 60 * 24 * 30;
const TOP_SOUNDS_LIMIT = 20;

const topSoundsKey = (spaceId: string) => `soundboard:top:${spaceId}`;

const countSpacePlay = async (spaceId: string, soundId: string) => {
  const key = topSoundsKey(spaceId);
  await redis
    .pipeline()
    .zincrby(key, 1, soundId)
    .expire(key, TOP_SOUNDS_TTL_SECONDS)
    .exec();
};

const requireSoundAccess = async (sound: APIExpression, userId: string) => {
  if (sound.spaceId)
    await requireSpacePermissions({
      spaceId: sound.spaceId,
      userId,
      needed: [],
    });
  else if (String(sound.authorId) !== userId)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You cannot use this sound",
    );
};

export default class SoundboardController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSoundboardSoundsQuery.parse(req.query);

      if (spaceId)
        await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: [],
        });

      const sounds = await execNormalizedMany<APIExpression>(
        db.query.expressionsTable.findMany({
          where: and(
            eq(expressionsTable.type, ExpressionType.Sound),
            spaceId
              ? eq(expressionsTable.spaceId, BigInt(spaceId))
              : or(
                  and(
                    eq(expressionsTable.authorId, BigInt(user.id)),
                    isNull(expressionsTable.spaceId),
                  ),
                  sql`${expressionsTable.spaceId} = any(array(
                    select sm."spaceId" from "space_members" sm
                    where sm."userId" = ${BigInt(user.id)}
                  ))`,
                ),
          ),
        }),
      );

      res.status(HttpStatusCode.Success).json(sounds);
    } catch (err) {
      next(err);
    }
  }

  static async top(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSoundboardTopQuery.parse(req.query);

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: [],
      });

      const rankedIds = await redis.zrevrange(
        topSoundsKey(spaceId),
        0,
        TOP_SOUNDS_LIMIT - 1,
      );
      if (rankedIds.length === 0) {
        res.status(HttpStatusCode.Success).json([]);
        return;
      }

      const existing = await db
        .select({ id: expressionsTable.id })
        .from(expressionsTable)
        .where(
          and(
            eq(expressionsTable.type, ExpressionType.Sound),
            inArray(
              expressionsTable.id,
              rankedIds.map((soundId) => BigInt(soundId)),
            ),
          ),
        );
      const existingIds = new Set(existing.map((row) => String(row.id)));

      res
        .status(HttpStatusCode.Success)
        .json(rankedIds.filter((soundId) => existingIds.has(soundId)));
    } catch (err) {
      next(err);
    }
  }

  static async send(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { channelId } = validateChannelParamsGet.parse(req.params);
      const { soundId } = validateSendSoundboardSoundBody.parse(req.body);

      const voiceState = await VoiceStateRedis.getState(user.id);
      if (!voiceState || String(voiceState.channelId) !== channelId)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Join this voice channel to play sounds",
        );

      if (voiceState.selfDeaf || voiceState.spaceDeaf)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You can't play sounds while deafened",
        );

      if (voiceState.spaceMute)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You can't play sounds while muted by a moderator",
        );

      const channel = await getChannel(channelId);
      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      const sound = await execNormalized<APIExpression>(
        db.query.expressionsTable.findFirst({
          where: eq(expressionsTable.id, BigInt(soundId)),
        }),
      );

      if (!sound || sound.type !== ExpressionType.Sound)
        throw new HttpException(HttpStatusCode.NotFound, "Sound not found");

      await requireSoundAccess(sound, user.id);

      const channelSpaceId = channel.spaceId ? String(channel.spaceId) : null;
      if (channelSpaceId) {
        const isExternal = String(sound.spaceId ?? "") !== channelSpaceId;
        await requireChannelPermissions({
          channelId,
          userId: user.id,
          needed: isExternal
            ? ["Speak", "UseSoundboard", "UseExternalSounds"]
            : ["Speak", "UseSoundboard"],
        });
      }

      const payload: VoiceChannelEffectSendPayload = {
        channelId,
        spaceId: channelSpaceId,
        userId: user.id,
        sound: {
          id: String(sound.id),
          name: sound.name,
          assetHash: sound.assetHash,
          volume: sound.volume ?? 1,
          emojiId: sound.emojiId ? String(sound.emojiId) : null,
          emojiName: sound.emojiName ?? null,
        },
      };

      const listeners = await VoiceStateRedis.listChannelStates(
        channelSpaceId,
        channelId,
      );
      const listenerIds = new Set(
        listeners.map((listener) => String(listener.userId)),
      );

      res.status(HttpStatusCode.NoContent).end();

      if (channelSpaceId)
        countSpacePlay(channelSpaceId, String(sound.id)).catch((error) =>
          logger.warn("Failed to count soundboard play", error),
        );

      await Promise.all(
        [...listenerIds].map((listenerId) =>
          emitEvent({
            user_id: listenerId,
            event: "VoiceChannelEffectSend",
            data: payload,
          }),
        ),
      );
    } catch (err) {
      next(err);
    }
  }
}
