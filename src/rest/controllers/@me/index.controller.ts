import { clearActivityHistory } from "@mutualzz/util/ActivityHistory.ts";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import crypto from "crypto";
import { setCache, deleteCache } from "@mutualzz/cache";
import {
  db,
  staffActionsTable,
  toPublicUser,
  toSelfUser,
  userSettingsTable,
  usersTable,
} from "@mutualzz/database";
import { logger } from "@mutualzz/rest";
import {
  bucketName,
  dominantHex,
  closeOwnedBotSessions,
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  generateHash,
  getAuthToken,
  genRandColor,
  postmark,
  redis,
  s3Client,
  deletePushTokensForUser,
  upsertPushToken,
  Snowflake,
  emitUserUpdate,
  isBotAccount,
  pickBotUsername,
} from "@mutualzz/util";
import { revokeAllSessions } from "@mutualzz/rest/util";
import type {
  APIMeSession,
  APIPrivateUser,
  APIUserSettings,
  StaffActionType,
} from "@mutualzz/types";
import {
  denormalizeSettingsPatch,
  flattenSettingsPatch,
  normalizeUserSettings,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { PresenceRemote } from "@mutualzz/gateway/Remote";
import {
  imageFileValidator,
  validateChangePassword,
  validateDeleteAccountBody,
  validateMeSettingsUpdate,
  validateMeUpdate,
  validatePushTokenDelete,
  validatePushTokenRegister,
  validateUsernameChange,
  validateVerifyEmail,
  zMultipartCrop,
} from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import sharp, { type Sharp } from "sharp";
import { BitField, userFlags } from "@mutualzz/bitfield";
import bcrypt from "bcrypt";
import { BCRYPT_SALT_ROUNDS } from "@mutualzz/rest/util";
import {
  listSessions,
  revokeOtherSessions as revokeOtherSessionsForUser,
  revokeSession,
} from "../../util/Session.ts";
import { z } from "zod";

export default class MeController {
  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const user = structuredClone(req.user);

      const { avatar, defaultAvatar, globalName } = validateMeUpdate.parse(
        req.body ?? {},
      );

      const avatarFile = req.file
        ? imageFileValidator.parse(req.file)
        : undefined;

      if (avatarFile && avatar)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Provide either avatar file or avatar hash, not both",
        );

      if (defaultAvatar && avatar)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Provide either defaultAvatar or avatar, not both",
        );

      if (globalName && globalName !== user.globalName) {
        user.globalName = globalName;
        if (isBotAccount(user))
          user.username = await pickBotUsername(globalName, user.username);
      }

      if (avatarFile) {
        if (user.avatar && !user.previousAvatars.includes(user.avatar)) {
          user.previousAvatars.unshift(user.avatar);
          if (user.previousAvatars.length >= 9) {
            const removedAvatar = user.previousAvatars.pop();

            if (removedAvatar) {
              const isGif = removedAvatar.startsWith("a_");
              const ext = isGif ? "gif" : "png";

              await s3Client.send(
                new DeleteObjectCommand({
                  Bucket: bucketName,
                  Key: `avatars/${user.id}/${removedAvatar}.${ext}`,
                }),
              );
            }
          }
        }

        const isGif = avatarFile.mimetype === "image/gif";
        let buffer: Buffer | Uint8Array = avatarFile.buffer;

        let expressionSharp: Sharp;
        if (isGif) {
          expressionSharp = sharp(buffer, {
            animated: true,
          });

          const crop = zMultipartCrop
            .optional()
            .parse(req.body.crop || undefined);
          if (crop) {
            expressionSharp = expressionSharp.extract({
              left: crop.x,
              top: crop.y,
              width: crop.width,
              height: crop.height,
            });

            buffer = await expressionSharp.toBuffer();
          }
        }

        const avatarHash = generateHash(
          buffer,
          avatarFile.mimetype.includes("gif"),
        );

        let existingAvatar = null;

        const storedExt = isGif ? "gif" : "png";

        try {
          const { Body } = await s3Client.send(
            new GetObjectCommand({
              Bucket: bucketName,
              Key: `avatars/${user.id}/${avatarHash}.${storedExt}`,
            }),
          );

          existingAvatar = Body;
        } catch {
          // Ignore since the avatar is already assigned null
        }

        if (!existingAvatar) {
          await s3Client.send(
            new PutObjectCommand({
              Bucket: bucketName,
              Body: buffer,
              Key: `avatars/${user.id}/${avatarHash}.${storedExt}`,
              ContentType: isGif ? "image/gif" : "image/png",
            }),
          );
        }

        user.avatar = avatarHash;
        user.accentColor = await dominantHex(buffer);
      }

      if (avatar !== undefined && !avatarFile) {
        if (avatar === null) {
          if (user.avatar && !user.previousAvatars.includes(user.avatar)) {
            user.previousAvatars.unshift(user.avatar);
            if (user.previousAvatars.length >= 9) {
              const removedAvatar = user.previousAvatars.pop();

              if (removedAvatar) {
                const isGif = removedAvatar.startsWith("a_");
                const ext = isGif ? "gif" : "png";

                await s3Client.send(
                  new DeleteObjectCommand({
                    Bucket: bucketName,
                    Key: `avatars/${user.id}/${removedAvatar}.${ext}`,
                  }),
                );
              }
            }
          }

          user.avatar = null;
          user.accentColor = genRandColor();
        } else if (avatar !== user.avatar) {
          if (!user.previousAvatars.includes(avatar))
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Avatar not found in previous avatars",
            );

          const isGif = avatar.startsWith("a_");
          if (isGif && !avatar.match(/^a_[a-f0-9]+$/i)) {
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid avatar hash format",
            );
          } else if (!isGif && !avatar.match(/^[a-f0-9]+$/i)) {
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid avatar hash format",
            );
          }

          user.previousAvatars = user.previousAvatars.filter(
            (prevAvatar) => prevAvatar !== avatar,
          );

          if (user.avatar && !user.previousAvatars.includes(user.avatar)) {
            user.previousAvatars.unshift(user.avatar);
            if (user.previousAvatars.length >= 9) {
              const removedAvatar = user.previousAvatars.pop();

              if (removedAvatar) {
                const isGif = removedAvatar.startsWith("a_");
                const ext = isGif ? "gif" : "png";

                await s3Client.send(
                  new DeleteObjectCommand({
                    Bucket: bucketName,
                    Key: `avatars/${user.id}/${removedAvatar}.${ext}`,
                  }),
                );
              }
            }
          }

          const storedExt = isGif ? "gif" : "png";

          user.avatar = avatar;

          try {
            const { Body: avatarObject } = await s3Client.send(
              new GetObjectCommand({
                Bucket: bucketName,
                Key: `avatars/${user.id}/${avatar}.${storedExt}`,
              }),
            );
            if (avatarObject) {
              user.accentColor = await dominantHex(
                Buffer.from(await avatarObject.transformToByteArray()),
              );
            }
          } catch {
            logger.warn(
              `Avatar ${avatar} not found in S3 for user ${user.id}, using random color`,
            );
            user.accentColor = genRandColor();
          }
        }
      }

      if (defaultAvatar) {
        if (user.avatar && !user.previousAvatars.includes(user.avatar)) {
          user.previousAvatars.unshift(user.avatar);
          if (user.previousAvatars.length >= 9) {
            const removedAvatar = user.previousAvatars.pop();

            if (removedAvatar) {
              const isGif = removedAvatar.startsWith("a_");
              const ext = isGif ? "gif" : "png";

              await s3Client.send(
                new DeleteObjectCommand({
                  Bucket: bucketName,
                  Key: `avatars/${user.id}/${removedAvatar}.${ext}`,
                }),
              );
            }
          }
        }

        user.avatar = null;

        user.defaultAvatar.type = defaultAvatar.type ?? 0;
        user.defaultAvatar.color = defaultAvatar.color ?? null;
        user.accentColor = defaultAvatar.color ?? genRandColor();
      }

      const newUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            username: user.username,
            globalName: user.globalName,
            avatar: user.avatar,
            accentColor: user.accentColor,
            previousAvatars: user.previousAvatars,
            defaultAvatar: user.defaultAvatar,
          })
          .where(eq(usersTable.id, BigInt(user.id)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!newUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update user",
        );

      res.status(HttpStatusCode.Success).json(toSelfUser(newUser));

      fireAndForgetAll([
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(newUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, toPublicUser(newUser)),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, newUser),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async updateSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const parsed = validateMeSettingsUpdate.parse(req.body);

      if (parsed.nsfwEnabled === true) {
        const verification = await db.query.usersTable.findFirst({
          columns: { ageVerifiedAt: true },
          where: eq(usersTable.id, BigInt(user.id)),
        });
        if (!verification?.ageVerifiedAt)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Age verification is required to enable NSFW content",
          );
      }

      const flatPatch = flattenSettingsPatch(parsed);
      const { spacePositions, ...patchWithoutSpaceOrder } = flatPatch;

      await db
        .insert(userSettingsTable)
        .values({
          userId: BigInt(user.id),
        })
        .onConflictDoUpdate({
          target: userSettingsTable.userId,
          set: { userId: BigInt(user.id) },
        });

      const existing = await db.query.userSettingsTable.findFirst({
        where: eq(userSettingsTable.userId, BigInt(user.id)),
      });

      const newSettings = denormalizeSettingsPatch(
        {
          ...patchWithoutSpaceOrder,
          ...(spacePositions && { spacePositions }),
        },
        existing ?? { updatedAt: new Date() },
      );

      const result = await execNormalized<APIUserSettings | null>(
        db
          .update(userSettingsTable)
          .set(newSettings)
          .where(eq(userSettingsTable.userId, BigInt(user.id)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!result)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update user settings",
        );

      const normalized = normalizeUserSettings(result);

      res.status(HttpStatusCode.Success).json(normalized);

      if (!normalized.shareActivity) {
        void PresenceRemote.clearAllMinecraftBridgeActivities(user.id).catch(
          () => null,
        );
      }

      fireAndForgetAll([
        {
          label: "event:UserSettingsUpdate",
          run: () =>
            emitEvent({
              event: "UserSettingsUpdate",
              user_id: user.id,
              data: normalized,
            }),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:set:userSettings",
          run: () => setCache("userSettings", user.id, normalized),
          meta: { userId: user.id },
        },
      ]);
    } catch (error) {
      next(error);
    }
  }

  static async verifyEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { code } = validateVerifyEmail.parse(req.body);

      const key = `emailVerify:${user.id}`;
      const storedCode = await redis.get(key);

      if (!storedCode)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid verification code",
          [
            {
              path: "code",
              message: "Invalid verification code",
            },
          ],
        );

      if (storedCode !== code)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid verification code",
          [
            {
              path: "code",
              message: "Invalid verification code",
            },
          ],
        );

      await redis.del(key);
      await redis.del(`emailVerifyCooldown:${user.id}`);

      const currentUserFlags = BitField.fromString(
        userFlags,
        user.flags.toString(),
      );

      currentUserFlags.add("Verified");

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            flags: currentUserFlags.toBigInt(),
          })
          .returning()
          .where(eq(usersTable.id, BigInt(user.id)))
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to verify email",
        );

      res.status(HttpStatusCode.Success).json(toSelfUser(updatedUser));

      fireAndForgetAll([
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(updatedUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, toPublicUser(updatedUser)),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, updatedUser),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async changeEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { code, email } = z
        .object({
          code: z.string().trim(),
          email: z.email().trim(),
        })
        .parse(req.body);

      if (email === user.email)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "The email cannot be same as the old one",
          [
            {
              path: "email",
              message: "The email cannot be same as the old one",
            },
          ],
        );

      const emailExists = await db.query.usersTable.findFirst({
        columns: {
          email: true,
        },
        where: eq(usersTable.email, email),
      });

      if (emailExists)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This email is already taken",
          [
            {
              path: "email",
              message: "This email is already taken",
            },
          ],
        );

      const key = `emailConfirm:${user.id}`;
      const storedCode = await redis.get(key);

      if (!storedCode)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid confirmation code",
          [
            {
              path: "code",
              message: "Invalid confirmation code",
            },
          ],
        );

      if (storedCode !== code)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Invalid verification code",
          [
            {
              path: "code",
              message: "Invalid confirmation code",
            },
          ],
        );

      await redis.del(key);
      await redis.del(`emailConfirmCooldown:${user.id}`);

      const currentUserFlags = BitField.fromString(
        userFlags,
        user.flags.toString(),
      );

      currentUserFlags.remove("Verified");

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            email,
            flags: currentUserFlags.toBigInt(),
          })
          .returning()
          .where(eq(usersTable.id, BigInt(user.id)))
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to change email",
        );

      res.status(HttpStatusCode.Success).json(toSelfUser(updatedUser));

      fireAndForgetAll([
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(updatedUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, toPublicUser(updatedUser)),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, updatedUser),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async changeUsername(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { username, password } = validateUsernameChange.parse(req.body);

      if (username === user.username)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "The new username cannot be same as the old one",
          [
            {
              path: "username",
              message: "The new username cannot be same as the old one",
            },
          ],
        );

      const usernameExists = await db.query.usersTable.findFirst({
        columns: {
          username: true,
        },
        where: eq(usersTable.username, username),
      });

      if (usernameExists)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This username is already taken",
          [
            {
              path: "username",
              message: "This username is already taken",
            },
          ],
        );

      const dbUser = await db.query.usersTable.findFirst({
        columns: {
          hash: true,
        },
        where: eq(usersTable.id, BigInt(user.id)),
      });

      if (!dbUser)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      const correctPassword = await bcrypt.compare(password, dbUser.hash);

      if (!correctPassword)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Password is incorrect",
          [
            {
              path: "password",
              message: "Password is incorrect",
            },
          ],
        );

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            username,
          })
          .where(eq(usersTable.id, BigInt(user.id)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to change password",
        );

      res.status(HttpStatusCode.Success).json(toSelfUser(updatedUser));

      fireAndForgetAll([
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(updatedUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, toPublicUser(updatedUser)),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, updatedUser),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async changeEmailUnverified(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;

      const currentUserFlags = BitField.fromString(
        userFlags,
        user.flags.toString(),
      );

      if (currentUserFlags.has("Verified"))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You cannot use this endpoint if your email is already verified",
        );

      const { email } = z
        .object({
          email: z.email().trim(),
        })
        .parse(req.body);

      if (email === user.email)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "The email cannot be same as the old one",
        );

      const emailExists = await db.query.usersTable.findFirst({
        columns: {
          email: true,
        },
        where: eq(usersTable.email, email),
      });

      if (emailExists)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This email is already taken",
        );

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            email,
          })
          .returning()
          .where(eq(usersTable.id, BigInt(user.id)))
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to change email",
        );

      await redis.del(
        `emailVerify:${user.id}`,
        `emailVerifyCooldown:${user.id}`,
      );

      res.status(HttpStatusCode.Success).json(toSelfUser(updatedUser));

      fireAndForgetAll([
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(updatedUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, toPublicUser(updatedUser)),
          meta: {
            userId: user.id,
          },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, updatedUser),
        },
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async sendEmailCode(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const cooldownKey = `emailVerifyCooldown:${user.id}`;
      const onCooldown = await redis.get(cooldownKey);

      if (onCooldown) {
        res.status(HttpStatusCode.Success).json({
          success: true,
        });

        return;
      }

      const code = crypto.randomInt(0, 999_999).toString().padStart(6, "0");
      const redisKey = `emailVerify:${user.id}`;

      await redis.set(redisKey, code, "EX", 900);
      await redis.set(cooldownKey, "1", "EX", 60);

      const sentEmail = await postmark.sendEmailWithTemplate({
        From: "verify@mutualzz.com",
        To: user.email,
        MessageStream: "email-verification",
        TemplateAlias: "email-verification",
        TemplateModel: {
          code,
          email: user.email,
        },
      });

      if (sentEmail.ErrorCode !== 0)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to send verification email",
        );

      res.status(HttpStatusCode.Success).json({
        success: true,
      });
    } catch (err) {
      next(err);
    }
  }

  static async confirmEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const cooldownKey = `emailConfirmCooldown:${user.id}`;
      const onCooldown = await redis.get(cooldownKey);

      if (onCooldown) {
        res.status(HttpStatusCode.Success).json({
          success: true,
        });

        return;
      }

      const code = crypto.randomInt(0, 999_999).toString().padStart(6, "0");

      const redisKey = `emailConfirm:${user.id}`;

      await redis.set(redisKey, code, "EX", 900);
      await redis.set(cooldownKey, "1", "EX", 60);

      const sentEmail = await postmark.sendEmailWithTemplate({
        From: "confirm@mutualzz.com",
        To: user.email,
        MessageStream: "email-confirm",
        TemplateAlias: "email-confirm",
        TemplateModel: {
          code,
          email: user.email,
        },
      });

      if (sentEmail.ErrorCode !== 0)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to send confirm email",
        );

      res.status(HttpStatusCode.Success).json({
        success: true,
      });
    } catch (err) {
      next(err);
    }
  }

  static async changePassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { currentPassword, newPassword } = validateChangePassword.parse(
        req.body,
      );

      const dbUser = await db.query.usersTable.findFirst({
        columns: {
          hash: true,
        },
        where: eq(usersTable.id, BigInt(user.id)),
      });

      if (!dbUser)
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

      const correctCurrentPassword = await bcrypt.compare(
        currentPassword,
        dbUser.hash,
      );

      if (!correctCurrentPassword)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Current password is incorrect",
          [
            {
              path: "currentPassword",
              message: "Current Password is incorrect",
            },
          ],
        );

      const newHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            hash: newHash,
          })
          .where(eq(usersTable.id, BigInt(user.id)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to change password",
        );

      await revokeAllSessions(user.id);

      fireAndForgetAll([
        {
          label: "event:UserForceLogout (me.changePassword)",
          run: () =>
            emitEvent({
              event: "UserForceLogout",
              user_id: user.id,
              data: {},
            }),
        },
      ]);

      res.status(HttpStatusCode.Success).json({
        success: true,
      });
    } catch (err) {
      next(err);
    }
  }

  static async registerPushToken(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;
      const { token, platform } = validatePushTokenRegister.parse(req.body);

      await upsertPushToken(user.id, token, platform);

      res.status(HttpStatusCode.NoContent).send();
    } catch (err) {
      if (err instanceof Error && err.message === "Invalid Expo push token") {
        next(
          new HttpException(HttpStatusCode.BadRequest, "Invalid push token"),
        );
        return;
      }

      next(err);
    }
  }

  static async deletePushToken(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;
      const { token } = validatePushTokenDelete.parse(req.body ?? {});

      await deletePushTokensForUser(user.id, token);

      res.status(HttpStatusCode.NoContent).send();
    } catch (err) {
      next(err);
    }
  }

  static async deleteAccount(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { confirmUsername, password } = validateDeleteAccountBody.parse(
        req.body,
      );

      if (confirmUsername !== user.username)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Username confirmation does not match",
        );

      const storedUser = await db.query.usersTable.findFirst({
        columns: { id: true, hash: true, flags: true, username: true },
        where: eq(usersTable.id, BigInt(user.id)),
      });

      if (!storedUser)
        throw new HttpException(HttpStatusCode.NotFound, "User not found");

      const passwordValid = await bcrypt.compare(password, storedUser.hash);
      if (!passwordValid)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Incorrect password",
        );

      const flags = BitField.fromString(userFlags, storedUser.flags.toString());

      if (flags.has("Deleted"))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This account has already been deleted",
        );

      if (flags.has("Founder"))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Founder accounts cannot be self-deleted",
        );

      await revokeAllSessions(user.id);

      const newFlags = flags.set("Deleted", true).toBigInt();

      await db
        .update(usersTable)
        .set({ flags: newFlags, deletionScheduledAt: new Date() })
        .where(eq(usersTable.id, BigInt(user.id)))
        .execute();

      await db.insert(staffActionsTable).values({
        id: BigInt(Snowflake.generate()),
        actorId: BigInt(user.id),
        targetId: BigInt(user.id),
        action: "user.delete" satisfies StaffActionType,
        reason: "Self-deleted account, erasure scheduled",
      });

      await Promise.all([
        deleteCache("authUser", user.id),
        deleteCache("user", user.id),
      ]);

      await closeOwnedBotSessions(user.id);

      fireAndForgetAll([
        {
          run: () =>
            emitEvent({
              event: "UserForceLogout",
              user_id: user.id,
              data: {},
            }),
          label: "event:UserForceLogout (me.deleteAccount)",
        },
      ]);

      res.status(HttpStatusCode.Success).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async clearActivityHistory(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const user = req.user;
      if (!user) {
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");
      }
      await clearActivityHistory(user.id);
      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }

  static async getSelf(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");
      }

      res.status(HttpStatusCode.Success).json(toSelfUser(req.user));
    } catch (err) {
      next(err);
    }
  }

  static async getSessions(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const token = getAuthToken(req.headers.authorization);
      const sessions = await listSessions(user.id);

      const sanitized: APIMeSession[] = sessions
        .map(({ sessionId, createdAt, lastUsedAt, token: sessionToken }) => ({
          sessionId,
          createdAt,
          lastUsedAt,
          current: !!token && sessionToken === token,
        }))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt);

      res.status(HttpStatusCode.Success).json(sanitized);
    } catch (err) {
      next(err);
    }
  }

  static async revokeSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { sessionId } = z
        .object({ sessionId: z.string().trim().min(1) })
        .parse(req.params);

      const sessions = await listSessions(user.id);
      const match = sessions.find((session) => session.sessionId === sessionId);

      if (!match?.token) {
        throw new HttpException(HttpStatusCode.NotFound, "Session not found");
      }

      await revokeSession(match.token);

      res.status(HttpStatusCode.Success).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async revokeOtherSessions(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { user } = req;
      const token = getAuthToken(req.headers.authorization);

      if (!token) {
        throw new HttpException(
          HttpStatusCode.Unauthorized,
          "Authorization token required",
        );
      }

      const revoked = await revokeOtherSessionsForUser(user.id, token);

      res.status(HttpStatusCode.Success).json({ success: true, revoked });
    } catch (err) {
      next(err);
    }
  }
}
