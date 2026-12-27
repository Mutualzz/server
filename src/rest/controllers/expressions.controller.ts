import type { NextFunction, Request, Response } from "express";
import type { APIExpression, APITopExpressions } from "@mutualzz/types";
import { ExpressionType, HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  EXPRESSION_LIMITS,
  imageFileValidator,
  soundFileValidator,
  stickerFileValidator,
  validateExpressionParams,
  validateExpressionPatchBody,
  validateExpressionPutBody,
  validateTopExpressionsQuery,
  zJsonString,
} from "@mutualzz/validators";
import { db, expressionsTable } from "@mutualzz/database";
import {
  bucketName,
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  generateHash,
  requireSpacePermissions,
  s3Client,
  Snowflake,
  clearTypingEmojisLater,
} from "@mutualzz/util";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import { prepareSticker } from "@mutualzz/util/stickers";
import {
  auditReason,
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import {
  getTopSpaceEmojis,
  getTopSpaceStickers,
} from "@mutualzz/util/topExpressions";
import {
  prepareSound,
  SOUND_CONTENT_TYPE,
  SOUND_EXTENSION,
} from "@mutualzz/util/soundboard";
import { and, count, eq, isNull } from "drizzle-orm";
import {
  deleteCache,
  getCache,
  invalidateCache,
  setCache,
} from "@mutualzz/cache";

const EXPRESSION_AUDIT_KEYS = [
  "name",
  "type",
  "volume",
  "emojiId",
  "emojiName",
  "description",
  "tags",
] as const;

const EXPRESSION_LIMIT_KEYS = {
  [ExpressionType.Emoji]: "emoji",
  [ExpressionType.Sticker]: "sticker",
  [ExpressionType.Sound]: "sound",
} as const;

const EXPRESSION_LABELS = {
  [ExpressionType.Emoji]: "emojis",
  [ExpressionType.Sticker]: "stickers",
  [ExpressionType.Sound]: "sounds",
} as const;

const CUSTOM_EMOJI_TAG = /^\d{5,}$/;

const assertUsableEmoji = async (emojiId: string, userId: string) => {
  const emoji = await execNormalized<APIExpression>(
    db.query.expressionsTable.findFirst({
      where: eq(expressionsTable.id, BigInt(emojiId)),
    }),
  );

  if (!emoji || emoji.type !== ExpressionType.Emoji)
    throw new HttpException(HttpStatusCode.BadRequest, "Emoji not found");

  if (emoji.spaceId)
    await requireSpacePermissions({
      spaceId: emoji.spaceId,
      userId,
      needed: [],
    });
  else if (String(emoji.authorId) !== userId)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You cannot use this emoji",
    );
};

export default class ExpressionsController {
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const {
        spaceId,
        type,
        name,
        crop,
        volume,
        emojiId,
        emojiName,
        description,
        tags,
        trimStartMs,
        trimEndMs,
      } = validateExpressionPutBody.parse({
        ...req.body,
        crop: zJsonString.optional().parse(req.body.crop || undefined),
      });

      const expressionType = parseInt(type) as ExpressionType;
      const isSound = expressionType === ExpressionType.Sound;
      const isSticker = expressionType === ExpressionType.Sticker;
      const limit = EXPRESSION_LIMITS[EXPRESSION_LIMIT_KEYS[expressionType]];
      const label = EXPRESSION_LABELS[expressionType];

      if (spaceId) {
        await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["CreateExpressions"],
        });

        const { counted } = await db
          .select({
            counted: count(),
          })
          .from(expressionsTable)
          .where(
            and(
              eq(expressionsTable.spaceId, BigInt(spaceId)),
              eq(expressionsTable.type, expressionType),
            ),
          )
          .then((r) => r[0]);

        if (counted >= limit)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            `Space has reached its maximum number of ${label}`,
          );
      } else {
        const { counted } = await db
          .select({ counted: count() })
          .from(expressionsTable)
          .where(
            and(
              eq(expressionsTable.authorId, BigInt(user.id)),
              isNull(expressionsTable.spaceId),
              eq(expressionsTable.type, expressionType),
            ),
          )
          .then((r) => r[0]);

        if (counted >= limit)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            `You have reached the maximum number of ${label}`,
          );
      }

      const id = BigInt(Snowflake.generate());

      let buffer: Buffer | Uint8Array;
      let assetHash: string;
      let storedExt: string;
      let contentType: string;
      let durationMs: number | null = null;

      if (isSound) {
        const soundFile = soundFileValidator.parse(req.file);
        if (emojiId) await assertUsableEmoji(emojiId, user.id);

        const prepared = await prepareSound(soundFile.buffer, {
          startMs: trimStartMs,
          endMs: trimEndMs,
        });
        buffer = prepared.buffer;
        durationMs = prepared.durationMs;
        assetHash = generateHash(buffer, false);
        storedExt = SOUND_EXTENSION;
        contentType = SOUND_CONTENT_TYPE;
      } else if (isSticker) {
        const stickerFile = stickerFileValidator.parse(req.file);
        if (tags && CUSTOM_EMOJI_TAG.test(tags))
          await assertUsableEmoji(tags, user.id);
        const prepared = await prepareSticker(stickerFile.buffer);
        buffer = prepared.buffer;
        assetHash = generateHash(buffer, prepared.animated);
        storedExt = prepared.animated ? "gif" : "png";
        contentType = prepared.animated ? "image/gif" : "image/png";
      } else {
        const expressionFile = imageFileValidator.parse(req.file);
        const isGif = expressionFile.mimetype === "image/gif";
        buffer = expressionFile.buffer;

        if (isGif && crop) {
          const { x, y, width, height } = crop;
          buffer = await sharp(expressionFile.buffer, { animated: true })
            .extract({ left: x, top: y, width, height })
            .toBuffer();
        }

        assetHash = generateHash(buffer, isGif);
        storedExt = isGif ? "gif" : "png";
        contentType = isGif ? "image/gif" : "image/png";
      }

      let existingAsset = null;

      try {
        const { Body } = await s3Client.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: `expressions/${id}/${assetHash}.${storedExt}`,
          }),
        );

        existingAsset = Body;
      } catch {
        // Ignore
      }

      if (!existingAsset)
        await s3Client.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Body: buffer,
            Key: `expressions/${id}/${assetHash}.${storedExt}`,
            ContentType: contentType,
          }),
        );

      const newExpression = await execNormalized<APIExpression | null>(
        db
          .insert(expressionsTable)
          .values({
            id,
            type: expressionType,
            authorId: BigInt(user.id),
            spaceId: spaceId ? BigInt(spaceId) : null,
            name: name || id.toString(),
            assetHash,
            ...(isSound
              ? {
                  volume: volume ?? 1,
                  emojiId: emojiId ? BigInt(emojiId) : null,
                  emojiName: emojiId ? null : (emojiName ?? null),
                  durationMs,
                }
              : {}),
            ...(isSticker
              ? {
                  description: description ?? null,
                  tags: tags ?? null,
                }
              : {}),
          })
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!newExpression)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Failed to create expression",
        );

      if (newExpression.spaceId)
        recordSpaceAudit({
          spaceId: newExpression.spaceId,
          actorId: user.id,
          action: "expression.create",
          targetId: newExpression.id,
          changes: createdAuditChanges(newExpression, EXPRESSION_AUDIT_KEYS),
          metadata: { name: newExpression.name, type: newExpression.type },
          reason: auditReason(req),
        });

      res.status(HttpStatusCode.Created).send(newExpression);

      fireAndForgetAll([
        {
          label: `event:${spaceId ? "space" : " user"}:ExpressionCreate`,
          run: () =>
            emitEvent({
              space_id: spaceId || undefined,
              user_id: !spaceId ? user.id : undefined,
              data: newExpression,
              event: "ExpressionCreate",
            }),
        },
        {
          label: "cache:set:expression",
          run: () => setCache("expression", newExpression.id, newExpression),
        },
        ...(spaceId
          ? [
              {
                label: "cache:invalidate:spaceHydrated",
                run: () => invalidateCache("spaceHydrated", spaceId),
              },
            ]
          : []),
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async top(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateTopExpressionsQuery.parse(req.query);

      await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: [],
      });

      const [emojis, stickers] = await Promise.all([
        getTopSpaceEmojis(spaceId),
        getTopSpaceStickers(spaceId),
      ]);

      const topExpressions: APITopExpressions = { emojis, stickers };
      res.status(HttpStatusCode.Success).json(topExpressions);
    } catch (err) {
      next(err);
    }
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { expressionId } = validateExpressionParams.parse(req.params);

      let expression = await getCache("expression", expressionId);
      if (expression)
        return res.status(HttpStatusCode.Success).json(expression);

      expression = await execNormalized<APIExpression>(
        db.query.expressionsTable.findFirst({
          where: eq(expressionsTable.id, BigInt(expressionId)),
        }),
      );

      if (!expression)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Expression not found",
        );

      return res.status(HttpStatusCode.Success).json(expression);
    } catch (err) {
      next(err);
    }
  }

  static async patch(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { expressionId } = validateExpressionParams.parse(req.params);

      let expression = await getCache("expression", expressionId);
      if (!expression)
        expression = await execNormalized<APIExpression>(
          db.query.expressionsTable.findFirst({
            where: eq(expressionsTable.id, BigInt(expressionId)),
          }),
        );

      if (!expression)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Expression not found",
        );

      const { name, volume, emojiId, emojiName, description, tags } =
        validateExpressionPatchBody(expression.type).parse(req.body);
      const isSound = expression.type === ExpressionType.Sound;
      const isSticker = expression.type === ExpressionType.Sticker;

      const isAuthor = BigInt(expression.authorId) === BigInt(user.id);
      if (expression.spaceId)
        await requireSpacePermissions({
          spaceId: expression.spaceId,
          userId: user.id,
          needed: isAuthor
            ? ["CreateExpressions", "ManageExpressions"]
            : ["ManageExpressions"],
          mode: "Any",
        });
      else if (!isAuthor)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You cannot edit this expression",
        );

      if (isSound && emojiId) await assertUsableEmoji(emojiId, user.id);
      if (isSticker && tags && CUSTOM_EMOJI_TAG.test(tags))
        await assertUsableEmoji(tags, user.id);

      const updatedExpression = await execNormalized<APIExpression | null>(
        db
          .update(expressionsTable)
          .set({
            ...(name !== undefined ? { name } : {}),
            ...(isSound && volume !== undefined ? { volume } : {}),
            ...(isSound && emojiId !== undefined
              ? {
                  emojiId: emojiId ? BigInt(emojiId) : null,
                  ...(emojiId ? { emojiName: null } : {}),
                }
              : {}),
            ...(isSound && emojiName !== undefined && !emojiId
              ? { emojiName }
              : {}),
            ...(isSticker && description !== undefined ? { description } : {}),
            ...(isSticker && tags !== undefined ? { tags } : {}),
          })
          .where(eq(expressionsTable.id, BigInt(expressionId)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedExpression)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Failed to update expression",
        );

      await setCache("expression", updatedExpression.id, updatedExpression);
      if (expression.spaceId)
        await invalidateCache("spaceHydrated", expression.spaceId);

      if (expression.spaceId)
        recordSpaceAudit({
          spaceId: expression.spaceId,
          actorId: user.id,
          action: "expression.update",
          targetId: expression.id,
          changes: diffAuditChanges(
            expression,
            updatedExpression,
            EXPRESSION_AUDIT_KEYS,
          ),
          metadata: {
            name: updatedExpression.name,
            type: updatedExpression.type,
          },
          reason: auditReason(req),
        });

      res.status(HttpStatusCode.Success).json(updatedExpression);

      fireAndForgetAll([
        {
          label: `event:${expression.spaceId ? "space" : "user"}:ExpressionUpdate`,
          run: () =>
            emitEvent({
              space_id: expression.spaceId || undefined,
              user_id: !expression.spaceId ? user.id : undefined,
              data: updatedExpression,
              event: "ExpressionUpdate",
            }),
        },
        {
          label: "cache:update:expression",
          run: () =>
            setCache("expression", updatedExpression.id, updatedExpression),
        },
        ...(expression.spaceId
          ? [
              {
                label: "cache:invalidate:spaceHydrated",
                run: () =>
                  invalidateCache("spaceHydrated", expression.spaceId!),
              },
            ]
          : []),
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { expressionId } = validateExpressionParams.parse(req.params);

      const expression = await execNormalized<APIExpression>(
        db.query.expressionsTable.findFirst({
          where: eq(expressionsTable.id, BigInt(expressionId)),
        }),
      );

      if (!expression)
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Expression not found",
        );

      if (expression.spaceId) {
        if (BigInt(expression.authorId) !== BigInt(user.id))
          await requireSpacePermissions({
            spaceId: expression.spaceId,
            userId: user.id,
            needed: ["ManageExpressions"],
          });
      } else if (BigInt(expression.authorId) !== BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You cannot delete this expression",
        );

      await db
        .delete(expressionsTable)
        .where(eq(expressionsTable.id, BigInt(expressionId)));

      clearTypingEmojisLater({ expressionId: String(expression.id) });

      if (expression.spaceId)
        recordSpaceAudit({
          spaceId: expression.spaceId,
          actorId: user.id,
          action: "expression.delete",
          targetId: expression.id,
          changes: deletedAuditChanges(expression, EXPRESSION_AUDIT_KEYS),
          metadata: { name: expression.name, type: expression.type },
          reason: auditReason(req),
        });

      res.status(HttpStatusCode.Success).json({
        id: expression.id,
        spaceId: expression.spaceId,
      });

      fireAndForgetAll([
        {
          label: `event:${expression.spaceId ? "space" : "user"}:ExpressionDelete`,
          run: () =>
            emitEvent({
              space_id: expression.spaceId || undefined,
              user_id: !expression.spaceId ? user.id : undefined,
              data: {
                id: expression.id,
                spaceId: expression.spaceId,
              },
              event: "ExpressionDelete",
            }),
        },
        {
          label: "cache:delete:expression",
          run: () => deleteCache("expression", expression.id),
        },
        ...(expression.spaceId
          ? [
              {
                label: "cache:invalidate:spaceHydrated",
                run: () =>
                  invalidateCache("spaceHydrated", expression.spaceId!),
              },
            ]
          : []),
      ]);

      const ext =
        expression.type === ExpressionType.Sound
          ? SOUND_EXTENSION
          : expression.assetHash.startsWith("a_")
            ? "gif"
            : "png";
      try {
        await s3Client.send(
          new DeleteObjectCommand({
            Bucket: bucketName,
            Key: `expressions/${expression.id}/${expression.assetHash}.${ext}`,
          }),
        );
      } catch {
        // Ignore cuz it might be deleted
      }
    } catch (err) {
      next(err);
    }
  }
}
