import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  allowLongStatements,
  channelsTable,
  db,
  rolesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  spacesTable,
  toPublicUser,
  userSettingsTable,
} from "@mutualzz/database";
import {
  bucketName,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  fireAndForgetAll,
  generateHash,
  getChannel,
  getMember,
  getSpace,
  assertSpaceNotInLockdown,
  attachSpaceTheme,
  getTheme,
  isFounder,
  isThemeSnowflakeId,
  requireSpacePermissions,
  s3Client,
  Snowflake,
  clearTypingEmojisLater,
} from "@mutualzz/util";
import {
  assertCanMarkNsfw,
  assertNsfwUnlockAllowed,
} from "@mutualzz/util/nsfw";
import type {
  APIChannel,
  APIRole,
  APISpace,
  APISpaceMember,
  APIUserSettings,
} from "@mutualzz/types";
import { ChannelType, HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  imageFileValidator,
  isReservedVanityCode,
  validateSpaceCreate,
  validateSpaceDeleteParams,
  validateSpaceGetBulkQuery,
  validateSpaceGetOneParams,
  validateSpaceUpdate,
  validateSpaceUpdateParams,
  zJsonString,
} from "@mutualzz/validators";
import { eq, inArray, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import sharp, { type Sharp } from "sharp";
import { handOverSpaceThemes } from "../../../util/themeSharing.ts";
import {
  auditReason,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog";
import {
  canSpaceUseVanity,
  systemChannelFlagsMask,
  memberFlags,
  permissionFlags,
  roleFlags,
} from "@mutualzz/bitfield";
import {
  deleteSpaceImage,
  storeSpaceImage,
  SPACE_COLUMN_IMAGE_KINDS,
  type SpaceColumnImageKind,
  type SpaceImageKind,
} from "@mutualzz/util/spaceImages.ts";
import { spaceGuideResourceImages } from "@mutualzz/util/spaceGuide.ts";
import { spaceEventCoverImages } from "@mutualzz/util/spaceEvents.ts";
import {
  assertAllowedSpaceLinks,
  assertKnownGames,
  resolveSpaceTraits,
} from "@mutualzz/util/spaceProfile.ts";

const joinedSpaceIds = (userId: string) =>
  db
    .select({ spaceId: spaceMembersTable.spaceId })
    .from(spaceMembersTable)
    .where(eq(spaceMembersTable.userId, BigInt(userId)));

export default class SpacesController {
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { crop, name } = validateSpaceCreate.parse({
        ...req.body,
        crop: zJsonString.optional().parse(req.body.crop || undefined),
      });

      const iconFile = imageFileValidator.optional().parse(req.file);

      const spaceId = BigInt(Snowflake.generate());

      const spaceValues: typeof spacesTable.$inferInsert = {
        id: spaceId,
        name,
        ownerId: BigInt(user.id),
      };

      if (iconFile) {
        const isGif = iconFile.mimetype === "image/gif";

        let iconSharp: Sharp;
        if (isGif) iconSharp = sharp(iconFile.buffer, { animated: true });
        else iconSharp = sharp(iconFile.buffer).toFormat("png");

        if (crop) {
          const { x, y, width, height } = crop;
          iconSharp = iconSharp.extract({
            left: x,
            top: y,
            width,
            height,
          });
        }

        const iconBuffer = await iconSharp.toBuffer();

        const iconHash = generateHash(
          iconBuffer,
          iconFile.mimetype.includes("gif"),
        );

        let existingIcon = null;
        const storedExt = isGif ? "gif" : "png";

        try {
          const { Body } = await s3Client.send(
            new GetObjectCommand({
              Bucket: bucketName,
              Key: `icons/spaces/${spaceId}/${iconHash}.${storedExt}`,
            }),
          );

          existingIcon = Body;
        } catch {
          // Ignore
        }

        if (!existingIcon) {
          await s3Client.send(
            new PutObjectCommand({
              Bucket: bucketName,
              Body: iconBuffer,
              Key: `icons/spaces/${spaceId}/${iconHash}.${storedExt}`,
              ContentType: isGif ? "image/gif" : "image/png",
            }),
          );
        }

        spaceValues.icon = iconHash;
      }

      const defaultTextChannelId = BigInt(Snowflake.generate());

      const { space, settings } = await db.transaction(async (tx) => {
        const newSpace = await execNormalized<APISpace | null>(
          tx
            .insert(spacesTable)
            .values({ ...spaceValues, systemChannelId: defaultTextChannelId })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!newSpace)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create space",
          );

        // Note: Keep adding bits when you need
        const everyoneRole = await execNormalized<APIRole | null>(
          tx

            .insert(rolesTable)
            .values({
              id: BigInt(newSpace.id),
              name: "@everyone",
              spaceId: BigInt(newSpace.id),
              flags: roleFlags.Everyone,
              allow:
                permissionFlags.ViewChannel |
                permissionFlags.SendMessages |
                permissionFlags.CreateInvites |
                permissionFlags.Connect |
                permissionFlags.Speak |
                permissionFlags.UseVAD |
                permissionFlags.AttachFiles |
                permissionFlags.ReadMessageHistory |
                permissionFlags.UseExternalEmojis |
                permissionFlags.UseExternalStickers |
                permissionFlags.UseSoundboard |
                permissionFlags.UseExternalSounds |
                permissionFlags.UseExternalApps |
                permissionFlags.EmbedLinks |
                permissionFlags.AddReactions |
                permissionFlags.ChangeNickname |
                permissionFlags.UseApplicationCommands |
                permissionFlags.CreatePublicThreads |
                permissionFlags.CreatePrivateThreads |
                permissionFlags.SendMessagesInThreads,
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!everyoneRole)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create default role",
          );

        const newMember = await execNormalized<APISpaceMember | null>(
          tx
            .insert(spaceMembersTable)
            .values({
              spaceId: BigInt(newSpace.id),
              userId: BigInt(user.id),
              flags: memberFlags.Owner,
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        await tx.insert(spaceMemberRolesTable).values({
          spaceId: BigInt(newSpace.id),
          userId: BigInt(user.id),
          roleId: BigInt(everyoneRole.id),
        });

        if (!newMember)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create space member",
          );

        const textCategory = await execNormalized<APIChannel | null>(
          tx
            .insert(channelsTable)
            .values({
              id: BigInt(Snowflake.generate()),
              type: ChannelType.Category,
              spaceId: BigInt(newSpace.id),
              name: "Text Channels",
              position: 0,
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!textCategory)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create default category",
          );

        const defaultTextChannel = await execNormalized<APIChannel | null>(
          tx
            .insert(channelsTable)
            .values({
              id: defaultTextChannelId,
              type: ChannelType.Text,
              spaceId: BigInt(newSpace.id),
              name: "General",
              position: 0,
              parentId: BigInt(textCategory.id),
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!defaultTextChannel)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create default channel",
          );

        const voiceCategory = await execNormalized<APIChannel | null>(
          tx
            .insert(channelsTable)
            .values({
              id: BigInt(Snowflake.generate()),
              type: ChannelType.Category,
              spaceId: BigInt(newSpace.id),
              name: "Voice Channels",
              position: 1,
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!voiceCategory)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create voice category",
          );

        const defaultVoiceChannel = await execNormalized<APIChannel | null>(
          tx
            .insert(channelsTable)
            .values({
              id: BigInt(Snowflake.generate()),
              type: ChannelType.Voice,
              spaceId: BigInt(newSpace.id),
              name: "General",
              position: 0,
              parentId: BigInt(voiceCategory.id),
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!defaultVoiceChannel)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create default voice channel",
          );

        const settings = await execNormalized<APIUserSettings | null>(
          tx
            .insert(userSettingsTable)
            .values({
              userId: BigInt(user.id),
              spacePositions: [BigInt(newSpace.id)],
            })
            .onConflictDoUpdate({
              target: userSettingsTable.userId,
              set: {
                spacePositions: sql`array_prepend(${newSpace.id}, COALESCE(${userSettingsTable.spacePositions}, ARRAY[]::bigint[]))`,
              },
            })
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!settings)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to create user settings",
          );

        const channels = [
          textCategory,
          defaultTextChannel,
          voiceCategory,
          defaultVoiceChannel,
        ].map((ch) => ({
          ...ch,
          space: newSpace,
        }));
        const roles = [everyoneRole];
        const members = [
          {
            ...newMember,
            user: toPublicUser(user),
          },
        ];

        void setCache("channel", textCategory.id, textCategory);
        void setCache("channel", defaultTextChannel.id, defaultTextChannel);
        void setCache("channel", voiceCategory.id, voiceCategory);
        void setCache("channel", defaultVoiceChannel.id, defaultVoiceChannel);
        void setCache("spaceMember", `${newSpace.id}:${user.id}`, newMember);
        void setCache("space", newSpace.id, newSpace);
        void setCache("userSettings", user.id, settings);

        return {
          space: {
            ...newSpace,
            channels,
            roles,
            members,
            owner: toPublicUser(user),
          },
          settings,
        };
      });

      const { channels, members, owner, ...plainSpace } = space;

      res.status(HttpStatusCode.Created).json(plainSpace);

      fireAndForgetAll([
        {
          label: "event:SpaceCreate",
          run: () =>
            emitEvent({
              event: "SpaceCreate",
              user_id: user.id,
              data: space,
            }),
          meta: {
            spaceId,
            userId: user.id,
          },
        },
        {
          label: "event:UserSettingsUpdate",
          run: () =>
            emitEvent({
              event: "UserSettingsUpdate",
              user_id: user.id,
              data: settings,
            }),
          meta: {
            userId: user.id,
          },
        },
      ]);
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateSpaceUpdateParams.parse(req.params);

      const { space } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: ["ManageSpace"],
      });

      const {
        name,
        description,
        nsfw,
        crop,
        themeId,
        vanityCode,
        vanityChannelId,
        systemChannelId,
        rulesChannelId,
        systemChannelFlags,
        verificationLevel,
        defaultNotificationLevel,
        bannerColor,
        locale,
        traits,
        links,
        showLinks,
        gameIds,
      } = validateSpaceUpdate.parse({
        ...req.body,
        crop: zJsonString.optional().parse(req.body.crop || undefined),
      });

      const uploadedFiles = (req.files ?? {}) as Partial<
        Record<SpaceColumnImageKind, Express.Multer.File[]>
      >;
      const imageChanges = SPACE_COLUMN_IMAGE_KINDS.map((kind) => ({
        kind,
        file: imageFileValidator.optional().parse(uploadedFiles[kind]?.[0]),
        remove: req.body[kind] === "",
        current: space[kind] ?? null,
      }));

      const updates: Partial<typeof spacesTable.$inferInsert> = {};

      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      if (nsfw !== undefined) {
        if (nsfw && !space.nsfw) await assertCanMarkNsfw(user.id);
        assertNsfwUnlockAllowed("space", nsfw, space);
        updates.nsfw = nsfw;
      }

      if (
        vanityCode !== undefined &&
        vanityCode !== (space.vanityCode ?? null)
      ) {
        if (vanityCode !== null) {
          if (!canSpaceUseVanity(space.flags))
            throw new HttpException(
              HttpStatusCode.Forbidden,
              "This space can't use a vanity URL",
            );

          if (isReservedVanityCode(vanityCode) && !isFounder(user))
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "This vanity code is reserved",
            );

          const existingSpace = await db.query.spacesTable.findFirst({
            columns: { id: true },
            where: eq(spacesTable.vanityCode, vanityCode),
          });

          if (existingSpace)
            throw new HttpException(
              HttpStatusCode.Conflict,
              "This vanity code is already taken",
            );
        }

        updates.vanityCode = vanityCode;
        updates.vanityUses = 0;
      }

      if (vanityChannelId !== undefined) {
        if (vanityChannelId !== null) {
          const landingChannel = await getChannel(vanityChannelId);
          if (
            landingChannel?.spaceId !== space.id ||
            landingChannel.type !== ChannelType.Text
          )
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid landing channel",
            );
        }

        updates.vanityChannelId = vanityChannelId
          ? BigInt(vanityChannelId)
          : null;
      }

      if (systemChannelId !== undefined) {
        if (systemChannelId !== null) {
          const systemChannel = await getChannel(systemChannelId);
          if (
            systemChannel?.spaceId !== space.id ||
            systemChannel.type !== ChannelType.Text
          )
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid system channel",
            );
        }

        updates.systemChannelId = systemChannelId
          ? BigInt(systemChannelId)
          : null;
      }

      if (rulesChannelId !== undefined) {
        if (rulesChannelId !== null) {
          const rulesChannel = await getChannel(rulesChannelId);
          if (
            rulesChannel?.spaceId !== space.id ||
            rulesChannel.type !== ChannelType.Text
          )
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid rules channel",
            );
        }

        updates.rulesChannelId = rulesChannelId ? BigInt(rulesChannelId) : null;
      }

      if (systemChannelFlags !== undefined)
        updates.systemChannelFlags =
          systemChannelFlags & systemChannelFlagsMask;

      if (verificationLevel !== undefined)
        updates.verificationLevel = verificationLevel;

      if (defaultNotificationLevel !== undefined)
        updates.defaultNotificationLevel = defaultNotificationLevel;

      if (themeId !== undefined) {
        if (themeId === null) {
          updates.themeId = null;
        } else if (isThemeSnowflakeId(themeId)) {
          const theme = await getTheme(themeId);
          const isOwnTheme = theme?.spaceId === spaceId;
          const isLibraryTheme =
            theme?.visibility === "public" && theme.status === "active";
          const keepsCurrent = themeId === space.themeId;
          if (
            !theme ||
            theme.status === "removed" ||
            !(isOwnTheme || isLibraryTheme || keepsCurrent)
          )
            throw new HttpException(
              HttpStatusCode.BadRequest,
              "Invalid space theme",
            );
          updates.themeId = themeId;
        } else {
          updates.themeId = themeId;
        }
      }

      if (bannerColor !== undefined) updates.bannerColor = bannerColor;
      if (locale !== undefined) updates.locale = locale;

      if (links !== undefined) {
        assertAllowedSpaceLinks(links);
        updates.links = links;
      }

      if (showLinks !== undefined) updates.showLinks = showLinks;

      if (traits !== undefined)
        updates.traits = await resolveSpaceTraits(user.id, space.id, traits);

      if (gameIds !== undefined) {
        await assertKnownGames(gameIds);
        updates.gameIds = gameIds;
      }

      const staleImages: { kind: SpaceImageKind; hash: string }[] = [];

      for (const { kind, file, remove, current } of imageChanges) {
        if (remove) {
          if (current) staleImages.push({ kind, hash: current });
          updates[kind] = null;
        } else if (file) {
          const hash = await storeSpaceImage(
            kind,
            space.id,
            file,
            kind === "icon" ? (crop ?? null) : null,
          );
          if (current && current !== hash)
            staleImages.push({ kind, hash: current });
          updates[kind] = hash;
        }
      }

      if (Object.keys(updates).length === 0) {
        res.status(HttpStatusCode.Success).json(await attachSpaceTheme(space));
        return;
      }

      const updatedSpace = await execNormalized<APISpace>(
        db
          .update(spacesTable)
          .set(updates)
          .where(eq(spacesTable.id, BigInt(space.id)))
          .returning()
          .then((rows) => rows[0] ?? null),
      );

      if (!updatedSpace)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update space",
        );

      for (const { kind, hash } of staleImages)
        void deleteSpaceImage(kind, space.id, hash);

      recordSpaceAudit({
        spaceId: space.id,
        actorId: user.id,
        action: "space.update",
        changes: diffAuditChanges(space, updatedSpace, Object.keys(updates)),
        reason: auditReason(req),
      });

      const spaceWithTheme = await attachSpaceTheme(updatedSpace);

      void setCache("space", updatedSpace.id, updatedSpace);
      void invalidateCache("spaceHydrated", updatedSpace.id);

      res.status(HttpStatusCode.Success).json(spaceWithTheme);

      void emitEvent({
        event: "SpaceUpdate",
        space_id: updatedSpace.id,
        data: spaceWithTheme,
      });
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateSpaceDeleteParams.parse(req.params);

      const space = await getSpace(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      assertSpaceNotInLockdown(space);

      if (BigInt(space.ownerId) !== BigInt(user.id))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have permission to delete this space",
        );

      await handOverSpaceThemes([BigInt(space.id)]);

      const guideImages = await spaceGuideResourceImages(space.id);
      const eventCovers = await spaceEventCoverImages(space.id);
      await Promise.all([
        ...SPACE_COLUMN_IMAGE_KINDS.map((kind) => {
          const hash = space[kind];
          return hash ? deleteSpaceImage(kind, space.id, hash) : null;
        }),
        ...guideImages.map((hash) =>
          deleteSpaceImage("guideResource", space.id, hash),
        ),
        ...eventCovers.map((hash) =>
          deleteSpaceImage("eventCover", space.id, hash),
        ),
      ]);

      const { settings, deletedSpace } = await db.transaction(async (tx) => {
        await allowLongStatements(tx);

        const updatedSettings = await execNormalized<APIUserSettings | null>(
          tx
            .update(userSettingsTable)
            .set({
              spacePositions: sql`array_remove(${userSettingsTable.spacePositions}, ${space.id})`,
            })
            .where(eq(userSettingsTable.userId, BigInt(user.id)))
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!updatedSettings)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to update user settings",
          );

        const deletedSpace = await execNormalized<APISpace | null>(
          tx
            .delete(spacesTable)
            .where(eq(spacesTable.id, BigInt(space.id)))
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!deletedSpace)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to delete space",
          );

        void deleteCache("space", space.id);
        clearTypingEmojisLater({ spaceId: space.id });
        void deleteCache("spaceMember", `${space.id}:${user.id}`);
        void deleteCache("spaceMembers", space.id);
        void setCache("userSettings", user.id, updatedSettings);
        void invalidateCache("spaceHydrated", space.id);

        return {
          settings: updatedSettings,
          deletedSpace: deletedSpace,
        };
      });

      res.status(HttpStatusCode.Success).json({ id: deletedSpace.id });

      fireAndForgetAll([
        {
          label: "event:SpaceDelete",
          run: () =>
            emitEvent({
              event: "SpaceDelete",
              space_id: deletedSpace.id,
              data: { id: deletedSpace.id },
            }),
          meta: {
            spaceId: deletedSpace.id,
          },
        },
        {
          label: "event:UserSettingsUpdate",
          run: () =>
            emitEvent({
              event: "UserSettingsUpdate",
              user_id: user.id,
              data: settings,
            }),
          meta: {
            userId: user.id,
          },
        },
      ]);
    } catch (error) {
      next(error);
    }
  }

  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const spaces = await execNormalizedMany<APISpace>(
        db.query.spacesTable.findMany({
          where: inArray(spacesTable.id, joinedSpaceIds(user.id)),
        }),
      );

      res.status(HttpStatusCode.Success).json(spaces);
    } catch (error) {
      next(error);
    }
  }

  static async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId } = validateSpaceGetOneParams.parse(req.params);

      const space = await getSpace(spaceId);

      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      const me = await getMember(spaceId, user.id, true);
      if (!me)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have permission to view this space",
        );

      res.status(HttpStatusCode.Success).json(space);
    } catch (error) {
      next(error);
    }
  }

  static async getBulk(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { limit } = validateSpaceGetBulkQuery.parse(req.query);

      const spaces = await execNormalizedMany<APISpace>(
        db.query.spacesTable.findMany({
          limit: limit || 50,
          where: inArray(spacesTable.id, joinedSpaceIds(user.id)),
        }),
      );

      res.status(HttpStatusCode.Success).json(spaces);
    } catch (error) {
      next(error);
    }
  }
}
