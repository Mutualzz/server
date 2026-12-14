import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  allowLongStatements,
  channelRecipientsTable,
  channelsTable,
  db,
} from "@mutualzz/database";
import type { APIChannel } from "@mutualzz/types";
import {
  ChannelType,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  THREAD_CHANNEL_TYPES,
} from "@mutualzz/types";
import { deleteThread, loadThread } from "@mutualzz/util/threads";
import {
  bucketName,
  canTypeInChannel,
  emitEvent,
  emitTypingStart,
  execNormalized,
  execNormalizedMany,
  fireAndForgetAll,
  generateHash,
  getChannel,
  getSpaceHydrated,
  isChannelRecipient,
  requireChannelPermissions,
  requireSpacePermissions,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import {
  assertCanMarkNsfw,
  assertNsfwUnlockAllowed,
} from "@mutualzz/util/nsfw";
import {
  imageFileValidator,
  validateChannelBodyCreate,
  validateChannelBodyUpdate,
  validateChannelBulkBodyPatch,
  validateChannelParamsDelete,
  validateChannelParamsGet,
  validateChannelParamsUpdate,
  validateChannelQueryDelete,
  zMultipartCrop,
} from "@mutualzz/validators";
import { and, eq, inArray, isNull, max, notInArray, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import sharp, { type Sharp } from "sharp";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { BitField, channelFlags } from "@mutualzz/bitfield";
import { z } from "zod";
import { findDisplacedChannels } from "@mutualzz/rest/util/channelPositions.ts";
import { VoiceRemote } from "@mutualzz/gateway";

async function assertParentInSpace(parentId: string, spaceId: string) {
  const parent = await getChannel(parentId);

  if (
    !parent ||
    String(parent.spaceId) !== String(spaceId) ||
    isThreadChannelType(parent.type)
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Invalid parent channel",
    );
}

export default class ChannelsController {
  static async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId } = validateChannelParamsGet.parse(req.params);

      const channel = await getChannel(channelId);

      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (channel.spaceId)
        await requireChannelPermissions({
          channelId: channel.id,
          userId: user.id,
          needed: ["ViewChannel"],
        });

      if (!channel.spaceId && !(await isChannelRecipient(channel.id, user.id)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have permission to view this channel",
        );

      if (isThreadChannelType(channel.type)) {
        res
          .status(HttpStatusCode.Success)
          .json(await loadThread(String(channel.id), user.id));
        return;
      }

      res.status(HttpStatusCode.Success).json(channel);
    } catch (err) {
      next(err);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { name, parentId, spaceId, ...rest } =
        validateChannelBodyCreate.parse(req.body);

      const type = parseInt(rest.type);

      switch (type) {
        case ChannelType.Text:
        case ChannelType.Voice:
        case ChannelType.Category:
        case ChannelType.Forum:
          break;
        default:
          throw new HttpException(
            HttpStatusCode.BadRequest,
            "Invalid channel type",
            [
              {
                path: "type",
                message: "Invalid channel type",
              },
            ],
          );
      }

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      if (parentId) {
        await assertParentInSpace(parentId, space.id);
        await requireChannelPermissions({
          userId: user.id,
          channelId: parentId,
          needed: ["ManageChannels"],
        });
      } else
        await requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: ["ManageChannels"],
        });

      const iconFile = imageFileValidator.optional().parse(req.file);

      const flags = BitField.fromBits(channelFlags, 0n);

      const channelValues: typeof channelsTable.$inferInsert = {
        id: BigInt(Snowflake.generate()),
        type,
        spaceId: BigInt(space.id),
        name,
        parentId: parentId == null ? null : BigInt(parentId),
      };

      if (iconFile) {
        const isGif = iconFile.mimetype === "image/gif";
        let buffer: Buffer | Uint8Array = iconFile.buffer;

        let iconSharp: Sharp;
        if (isGif) {
          iconSharp = sharp(buffer, {
            animated: true,
          });

          const crop = zMultipartCrop
            .optional()
            .parse(req.body.crop || undefined);
          if (crop) {
            iconSharp = iconSharp.extract({
              left: crop.x,
              top: crop.y,
              width: crop.width,
              height: crop.height,
            });

            buffer = await iconSharp.toBuffer();
          }
        }

        if (req.body.rounded === "true") flags.add("RoundedIcon");

        const iconHash = generateHash(
          buffer,
          iconFile.mimetype.includes("gif"),
        );

        let existingIcon = null;
        const storedExt = isGif ? "gif" : "png";

        try {
          const { Body } = await s3Client.send(
            new GetObjectCommand({
              Bucket: bucketName,
              Key: `icons/channels/${channelValues.id}/${iconHash}.${storedExt}`,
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
              Body: buffer,
              Key: `icons/channels/${channelValues.id}/${iconHash}.${storedExt}`,
              ContentType: isGif ? "image/gif" : "image/png",
            }),
          );
        }

        channelValues.icon = iconHash;
      }

      const created = await execNormalized<APIChannel | null>(
        db.transaction(async (tx) => {
          const lockKey = `${space.id}:${parentId ?? "root"}`;
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
          );

          const parentWhere =
            parentId == null
              ? isNull(channelsTable.parentId)
              : eq(channelsTable.parentId, BigInt(parentId));

          const maxPositionRow = await tx
            .select({ maxPos: max(channelsTable.position) })
            .from(channelsTable)
            .where(
              and(eq(channelsTable.spaceId, BigInt(space.id)), parentWhere),
            )
            .then((res) => (res.length ? res[0] : null));

          const positionBase = maxPositionRow?.maxPos ?? null;

          channelValues.position = (positionBase ?? -1) + 1;
          channelValues.flags = flags.bits;

          return await tx
            .insert(channelsTable)
            .values(channelValues)
            .returning()
            .then((res) => (res.length ? res[0] : null));
        }),
      );

      const channel = await (async () => {
        if (!created) return null;
        return created.parentId
          ? {
              ...created,
              parent: await getChannel(created.parentId),
            }
          : created;
      })();

      if (!channel)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create channel",
        );

      res.status(HttpStatusCode.Created).json(channel);

      fireAndForgetAll([
        {
          label: "event:ChannelCreate",
          run: () =>
            emitEvent({
              event: "ChannelCreate",
              space_id: channel.spaceId,
              data: channel,
            }),
        },
        {
          label: "cache:set:channel",
          run: () => setCache("channel", channel.id, channel),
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

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId } = validateChannelParamsUpdate.parse(req.params);

      const channel = await getChannel(channelId);

      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (channel.type === ChannelType.DM)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You cannot update DM channels",
        );

      if (isThreadChannelType(channel.type))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Threads are updated through the thread endpoint",
        );

      if (channel.type === ChannelType.GroupDM) {
        const recipient = await db.query.channelRecipientsTable.findFirst({
          where: and(
            eq(channelRecipientsTable.channelId, BigInt(channelId)),
            eq(channelRecipientsTable.userId, BigInt(user.id)),
          ),
        });

        if (!recipient)
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "You are not a participant of this group DM",
          );

        const iconFile = imageFileValidator.optional().parse(req.file);

        const { name } = validateChannelBodyUpdate
          .pick({ name: true })
          .parse(req.body);

        let icon = channel.icon;
        const flags = BitField.fromBits(channelFlags, BigInt(channel.flags));

        if (req.body.removeIcon === "true") {
          icon = null;
          flags.remove("RoundedIcon");
        } else if (iconFile) {
          const isGif = iconFile.mimetype === "image/gif";
          let buffer: Buffer | Uint8Array = iconFile.buffer;

          if (isGif) {
            let iconSharp = sharp(buffer, { animated: true });

            const crop = zMultipartCrop
              .optional()
              .parse(req.body.crop || undefined);
            if (crop) {
              iconSharp = iconSharp.extract({
                left: crop.x,
                top: crop.y,
                width: crop.width,
                height: crop.height,
              });
              buffer = await iconSharp.toBuffer();
            }
          }

          if (req.body.rounded === "true") flags.add("RoundedIcon");

          const iconHash = generateHash(
            buffer,
            iconFile.mimetype.includes("gif"),
          );
          const storedExt = isGif ? "gif" : "png";

          let existingIcon = null;
          try {
            const { Body } = await s3Client.send(
              new GetObjectCommand({
                Bucket: bucketName,
                Key: `icons/channels/${channel.id}/${iconHash}.${storedExt}`,
              }),
            );
            existingIcon = Body;
          } catch {
            // ignore
          }

          if (!existingIcon) {
            await s3Client.send(
              new PutObjectCommand({
                Bucket: bucketName,
                Body: buffer,
                Key: `icons/channels/${channel.id}/${iconHash}.${storedExt}`,
                ContentType: isGif ? "image/gif" : "image/png",
              }),
            );
          }

          icon = iconHash;
        }

        const updatedChannel = await execNormalized<APIChannel | null>(
          db
            .update(channelsTable)
            .set({
              name: name ?? channel.name,
              icon,
              flags: flags.bits,
            })
            .where(eq(channelsTable.id, BigInt(channel.id)))
            .returning()
            .then((res) => (res.length ? res[0] : null)),
        );

        if (!updatedChannel)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to update group DM",
          );

        await deleteCache("channel", channel.id);

        const hydratedChannel = await getChannel(channel.id);
        if (!hydratedChannel)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to retrieve updated group DM",
          );

        res.status(HttpStatusCode.Success).json(hydratedChannel);

        fireAndForgetAll([
          {
            label: "event:ChannelUpdate",
            run: () =>
              emitEvent({
                event: "ChannelUpdate",
                channel_id: channel.id,
                data: hydratedChannel,
              }),
          },
        ]);

        return;
      }

      if (channel.spaceId)
        await requireChannelPermissions({
          channelId: channel.id,
          userId: user.id,
          needed: ["ManageChannels"],
        });

      const { name, topic, nsfw, rateLimitPerUser, parentId, position } =
        validateChannelBodyUpdate.parse(req.body);

      if (nsfw && !channel.nsfw) await assertCanMarkNsfw(user.id);
      assertNsfwUnlockAllowed("channel", nsfw, channel);

      if (parentId && channel.spaceId)
        await assertParentInSpace(parentId, channel.spaceId);

      const newParentId: bigint | null | undefined =
        parentId === undefined
          ? channel.parentId
            ? BigInt(channel.parentId)
            : null
          : parentId === null
            ? null
            : BigInt(parentId);

      const updatedChannel = await execNormalized<APIChannel | null>(
        db
          .update(channelsTable)
          .set({
            name: name ?? channel.name,
            topic: topic ?? channel.topic,
            nsfw: nsfw ?? channel.nsfw,
            rateLimitPerUser: rateLimitPerUser ?? channel.rateLimitPerUser,
            parentId: newParentId,
            position: position ?? channel.position,
          })
          .where(eq(channelsTable.id, BigInt(channel.id)))
          .returning()
          .then((res) => (res.length ? res[0] : null)),
      );

      if (!updatedChannel)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update channel",
        );

      await deleteCache("channel", channel.id);

      const eventChannel = (await getChannel(channel.id)) ?? updatedChannel;

      res.status(HttpStatusCode.Success).json(updatedChannel);

      fireAndForgetAll([
        {
          label: "event:ChannelUpdate",
          run: () =>
            emitEvent({
              event: "ChannelUpdate",
              channel_id: channel.id,
              data: eventChannel,
            }),
        },
        ...(updatedChannel.spaceId
          ? [
              {
                label: "cache:invalidate:spaceHydrated",
                run: () =>
                  invalidateCache("spaceHydrated", updatedChannel.spaceId!),
              },
              {
                label: "voice:recheck",
                run: () =>
                  VoiceRemote.scheduleVoiceRecheck(updatedChannel.spaceId!),
              },
            ]
          : []),
      ]);
    } catch (err) {
      next(err);
    }
  }

  static async updateBulk(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { spaceId, channels } = validateChannelBulkBodyPatch.parse(
        req.body,
      );

      const space = await getSpaceHydrated(spaceId);
      if (!space)
        throw new HttpException(HttpStatusCode.NotFound, "Space not found");

      await requireSpacePermissions({
        spaceId: space.id,
        userId: user.id,
        needed: ["ManageChannels"],
      });

      const displacedIds: string[] = [];

      const newChannels: APIChannel[] = await db.transaction(async (tx) => {
        const updated: APIChannel[] = [];

        const resolved: {
          chBody: (typeof channels)[number];
          channel: NonNullable<Awaited<ReturnType<typeof getChannel>>>;
        }[] = [];

        for (const chBody of channels) {
          const channel = await getChannel(chBody.id);
          if (!channel)
            throw new HttpException(
              HttpStatusCode.NotFound,
              `Channel with ID ${chBody.id} not found`,
            );

          if (!channel.spaceId || channel.spaceId !== spaceId)
            throw new HttpException(
              HttpStatusCode.BadRequest,
              `Channel ${chBody.id} does not belong to space ${spaceId}`,
            );

          if (isThreadChannelType(channel.type))
            throw new HttpException(
              HttpStatusCode.BadRequest,
              `Channel ${chBody.id} is a thread`,
            );

          if (chBody.parentId)
            await assertParentInSpace(chBody.parentId, spaceId);

          resolved.push({ chBody, channel });
        }

        if (
          resolved.some(({ chBody, channel }) => chBody.nsfw && !channel.nsfw)
        )
          await assertCanMarkNsfw(user.id);
        for (const { chBody, channel } of resolved)
          assertNsfwUnlockAllowed("channel", chBody.nsfw, channel);

        for (let i = 0; i < resolved.length; i++) {
          const entry = resolved[i];
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          if (!entry)
            throw new HttpException(
              HttpStatusCode.InternalServerError,
              `Missing resolved channel at index ${i}`,
            );

          const staged = await tx
            .update(channelsTable)
            .set({
              position: -32768 + i,
            })
            .where(eq(channelsTable.id, BigInt(entry.channel.id)))
            .returning()
            .then((res) => (res.length ? res[0] : null));

          if (!staged)
            throw new HttpException(
              HttpStatusCode.InternalServerError,
              `Failed to stage channel with ID ${entry.channel.id}`,
            );
        }

        const requestedIds = new Set(
          resolved.map(({ channel }) => String(channel.id)),
        );
        const takenPositions = new Map<string, Set<number>>();
        for (const { chBody, channel } of resolved) {
          const parentKey = String(
            (chBody.parentId === undefined
              ? channel.parentId
              : chBody.parentId) ?? "root",
          );
          const taken = takenPositions.get(parentKey) ?? new Set<number>();
          taken.add(chBody.position ?? channel.position);
          takenPositions.set(parentKey, taken);
        }

        const siblings = await tx
          .select({
            id: channelsTable.id,
            parentId: channelsTable.parentId,
            position: channelsTable.position,
          })
          .from(channelsTable)
          .where(
            and(
              eq(channelsTable.spaceId, BigInt(spaceId)),
              notInArray(channelsTable.type, [...THREAD_CHANNEL_TYPES]),
            ),
          )
          .orderBy(channelsTable.position, channelsTable.id);

        for (const displaced of findDisplacedChannels(
          siblings.filter((sibling) => !requestedIds.has(String(sibling.id))),
          takenPositions,
        )) {
          await tx
            .update(channelsTable)
            .set({ position: displaced.position })
            .where(eq(channelsTable.id, displaced.id));
          displacedIds.push(displaced.id.toString());
        }

        for (const { chBody, channel } of resolved) {
          const nextParentId: bigint | null | undefined =
            chBody.parentId === undefined
              ? undefined
              : chBody.parentId === null
                ? null
                : BigInt(chBody.parentId);

          const newChannel = await execNormalized<APIChannel | null>(
            tx
              .update(channelsTable)
              .set({
                name: chBody.name ?? channel.name,
                topic: chBody.topic ?? channel.topic,
                nsfw: chBody.nsfw ?? channel.nsfw,
                rateLimitPerUser:
                  chBody.rateLimitPerUser ?? channel.rateLimitPerUser,
                parentId: nextParentId,
                position: chBody.position ?? channel.position,
              })
              .where(eq(channelsTable.id, BigInt(channel.id)))
              .returning()
              .then((res) => (res.length ? res[0] : null)),
          );

          if (!newChannel)
            throw new HttpException(
              HttpStatusCode.InternalServerError,
              `Failed to update channel with ID ${chBody.id}`,
            );

          updated.push(newChannel);
        }

        return updated;
      });

      const changedIds = [
        ...newChannels.map((channel) => String(channel.id)),
        ...displacedIds,
      ];
      await Promise.all(
        changedIds.map((channelId) => deleteCache("channel", channelId)),
      );

      const eventChannels = (
        await Promise.all(changedIds.map((channelId) => getChannel(channelId)))
      ).filter((channel) => channel !== null);

      res.status(HttpStatusCode.Success).json(newChannels);

      fireAndForgetAll([
        {
          label: "voice:recheck",
          run: () => VoiceRemote.scheduleVoiceRecheck(spaceId),
        },
        {
          label: "event:ChannelUpdateBulk",
          run: () =>
            emitEvent({
              event: "ChannelUpdateBulk",
              space_id: spaceId,
              data: eventChannels,
            }),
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

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId } = validateChannelParamsDelete.parse(req.params);
      const { parentOnly } = validateChannelQueryDelete.parse(req.query);

      const channel = await getChannel(channelId);

      if (!channel)
        throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

      if (channel.spaceId && !isThreadChannelType(channel.type)) {
        await requireChannelPermissions({
          channelId: channel.id,
          userId: user.id,
          needed: ["ManageChannels"],
        });
      } else if (channel.spaceId) {
        await requireChannelPermissions({
          channelId: channel.id,
          userId: user.id,
          needed: ["ManageThreads"],
        });
      } else if (
        !channel.ownerId ||
        BigInt(channel.ownerId) !== BigInt(user.id)
      ) {
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You do not have permission to delete this channel",
        );
      }

      if (isThreadChannelType(channel.type)) {
        await deleteThread(channel);
        res.status(HttpStatusCode.Success).json({
          id: channel.id,
          spaceId: channel.spaceId,
        });
        return;
      }

      const deletedChannels = await db.transaction(async (tx) => {
        await allowLongStatements(tx);

        const removedParentIds = [BigInt(channel.id)];
        if (parentOnly === false && channel.type === ChannelType.Category) {
          const children = await tx
            .select({ id: channelsTable.id })
            .from(channelsTable)
            .where(eq(channelsTable.parentId, BigInt(channel.id)));
          removedParentIds.push(...children.map((child) => child.id));
        }

        await tx
          .delete(channelsTable)
          .where(
            and(
              inArray(channelsTable.parentId, removedParentIds),
              inArray(channelsTable.type, [...THREAD_CHANNEL_TYPES]),
            ),
          );

        const deletedChildren =
          parentOnly === false && channel.type === ChannelType.Category
            ? await execNormalizedMany<APIChannel>(
                tx
                  .delete(channelsTable)
                  .where(eq(channelsTable.parentId, BigInt(channel.id)))
                  .returning(),
              )
            : [];

        const deletedParent = await execNormalized<APIChannel | null>(
          tx
            .delete(channelsTable)
            .where(eq(channelsTable.id, BigInt(channel.id)))
            .returning()
            .then((rows) => (rows.length ? rows[0] : null)),
        );

        if (!deletedParent)
          throw new HttpException(
            HttpStatusCode.InternalServerError,
            "Failed to delete channel",
          );

        return [...deletedChildren, deletedParent];
      });

      if (parentOnly === false && channel.type === ChannelType.Category) {
        res.status(HttpStatusCode.Success).json(
          deletedChannels.map((ch) => ({
            id: ch.id,
            spaceId: ch.spaceId,
          })),
        );

        fireAndForgetAll([
          ...deletedChannels
            .filter((ch) => ch.type === ChannelType.Voice && ch.spaceId)
            .map((ch) => ({
              label: `voice:kickChannelFromVoice:${ch.id}`,
              run: () =>
                VoiceRemote.kickChannelFromVoice(
                  ch.spaceId!,
                  ch.id,
                  "Voice channel deleted",
                ),
            })),
          {
            label: "event:BulkChannelDelete",
            run: () =>
              emitEvent({
                event: "ChannelDeleteBulk",
                space_id: channel.spaceId,
                data: deletedChannels.map((ch) => ({
                  id: ch.id,
                  spaceId: ch.spaceId,
                })),
              }),
          },
          ...deletedChannels.map((ch) => ({
            label: `cache:delete:channel:${ch.id}`,
            run: () => deleteCache("channel", ch.id),
          })),
          ...(channel.spaceId
            ? [
                {
                  label: `cache:invalidate:spaceHydrated:${channel.spaceId}`,
                  run: () => invalidateCache("spaceHydrated", channel.spaceId!),
                },
              ]
            : []),
        ]);

        return;
      }

      res.status(HttpStatusCode.Success).json({
        id: channel.id,
        spaceId: channel.spaceId,
      });

      fireAndForgetAll([
        ...(channel.type === ChannelType.Voice && channel.spaceId
          ? [
              {
                label: "voice:kickChannelFromVoice",
                run: () =>
                  VoiceRemote.kickChannelFromVoice(
                    channel.spaceId!,
                    channel.id,
                    "Voice channel deleted",
                  ),
              },
            ]
          : []),
        {
          label: "event:ChannelDelete",
          run: () =>
            emitEvent({
              event: "ChannelDelete",
              channel_id: channel.id,
              data: {
                id: channel.id,
                spaceId: channel.spaceId,
              },
            }),
        },
        {
          label: "cache:delete:channel",
          run: () => deleteCache("channel", channel.id),
        },
        ...(channel.spaceId
          ? [
              {
                label: "cache:invalidate:spaceHydrated",
                run: () => invalidateCache("spaceHydrated", channel.spaceId!),
              },
              {
                label: "voice:recheck",
                run: () => VoiceRemote.scheduleVoiceRecheck(channel.spaceId!),
              },
            ]
          : []),
      ]);

      if (channel.icon) {
        const ext = channel.icon.startsWith("a_") ? "gif" : "png";
        try {
          await s3Client.send(
            new DeleteObjectCommand({
              Bucket: bucketName,
              Key: `icons/channels/${channel.id}/${channel.icon}.${ext}`,
            }),
          );
        } catch {
          // ignore since it might be already deleted
        }
      }
    } catch (err) {
      next(err);
    }
  }

  static async typing(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const { channelId } = z
        .object({
          channelId: z.string("Invalid Channel ID"),
        })
        .parse(req.params);

      if (!(await canTypeInChannel(user.id, channelId)))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You can't type in this channel",
        );

      res.sendStatus(HttpStatusCode.NoContent);

      emitTypingStart(user.id, channelId);
    } catch (err) {
      next(err);
    }
  }
}
