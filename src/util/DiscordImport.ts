import {
  channelFlags,
  memberFlags,
  permissionFlags,
  roleFlags,
} from "@mutualzz/bitfield";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import { Logger } from "@mutualzz/logger";
import {
  channelForumSettingsTable,
  channelForumTagsTable,
  channelRoleOverwritesTable,
  channelsTable,
  type DatabaseTransaction,
  db,
  expressionsTable,
  invitesTable,
  rolesTable,
  spaceDiscordImportsTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  spacesTable,
  userSettingsTable,
} from "@mutualzz/database";
import type {
  APIChannel,
  APIChannelPermissionOverwrite,
  APIExpression,
  APIMemberRole,
  APIRole,
  APISpace,
  APISpaceMember,
  APIUserSettings,
  DiscordImportStage,
} from "@mutualzz/types";
import {
  ChannelType,
  ExpressionType,
  HttpException,
  HttpStatusCode,
  InviteType,
} from "@mutualzz/types";
import {
  CHANNEL_SLOWMODE_MAX_SECONDS,
  CHANNEL_TOPIC_MAX_LENGTH,
} from "@mutualzz/validators";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  ContentPolicyRejection,
  scanBufferForChildSafety,
} from "./childSafety.ts";
import { detectMediaType } from "./contentSafety.ts";
import { firstTextChannelId } from "./systemChannel.ts";
import { checkImageBuffer } from "./nsfwScan/uploadCheck.ts";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  bucketName,
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  generateHash,
  getChannel,
  getSpace,
  getSpaceHydrated,
  redis,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import {
  type DiscordGuild,
  type DiscordGuildChannel,
  discordEmojiUrl,
  discordForumRequiresTag,
  discordForumSortsByCreation,
  discordForumUsesGallery,
  discordGuildIconUrl,
  DiscordStickerFormat,
  discordStickerUrl,
  fetchDiscordGuild,
  importedForumEmoji,
  importedForumTags,
  fetchDiscordGuildChannels,
  fetchDiscordGuildEmojis,
  fetchDiscordGuildRoles,
  fetchDiscordGuildStickers,
  isImportableDiscordSticker,
  leaveDiscordGuild,
  mapDiscordChannelType,
  importedOverwrites,
  mapDiscordPermissions,
  overwritesIgnoringCategory,
  overwritesMatch,
  sortDiscordChannelsForDisplay,
} from "./discordApi.ts";

const logger = new Logger({ tag: "DiscordImport" });

export const MAX_IMPORTED_EXPRESSIONS = 100;
const MAX_EXPRESSION_NAME_LENGTH = 32;

const expressionNameKey = (type: ExpressionType, name: string) =>
  `${type}:${name.toLowerCase()}`;
const DISCORD_CATEGORY_TYPE = 4;
const IMPORTED_ICON_SIZE = 512;
const MAX_DESCRIPTION_LENGTH = 1000;
const IMPORT_GRANT_TTL_SECONDS = 30 * 60;
const FORUM_LAYOUT_LIST = 0;
const FORUM_LAYOUT_GALLERY = 1;
const FORUM_SORT_LATEST_ACTIVITY = 0;
const FORUM_SORT_CREATION_DATE = 1;

const clampSlowmode = (seconds: number | undefined) =>
  Math.min(Math.max(Math.trunc(seconds ?? 0), 0), CHANNEL_SLOWMODE_MAX_SECONDS);

export type DiscordImportProgressCallback = (
  stage: DiscordImportStage,
  completed: number,
  total: number,
) => void;

export interface DiscordImportSelection {
  channelIds?: string[];
  roleIds?: string[];
  emojiIds?: string[];
  stickerIds?: string[];
}

interface RunDiscordImportOptions {
  userId: string;
  guildId: string;
  spaceName?: string;
  targetSpaceId?: string;
  selection?: DiscordImportSelection;
  onProgress?: DiscordImportProgressCallback;
  ipAddress?: string;
}

interface ImportScanContext {
  userId: string;
  ipAddress: string;
  route: string;
  spaceId: string | null;
}

const scanImportedImage = (
  buffer: Buffer,
  filename: string,
  scanContext: ImportScanContext,
) =>
  scanBufferForChildSafety(buffer, detectMediaType(buffer) ?? "image/png", {
    ...scanContext,
    filename,
  });

const importedImageAllowed = async (
  buffer: Buffer,
  scanContext: ImportScanContext,
) =>
  (await checkImageBuffer({
    buffer,
    contentType: detectMediaType(buffer) ?? "image/png",
    uploaderId: scanContext.userId,
    targetType: "discord_import",
    spaceId: scanContext.spaceId,
  })) === "clean";

interface ExpressionDownload {
  discordId: string;
  url: string;
  name: string;
  type: ExpressionType;
  isAnimated: boolean;
}

export interface DiscordImportGrant {
  leaveAfterImport: boolean;
}

const firstRow = <Row>(rows: Row[]) => (rows.length ? rows[0] : null);

const isSelected = (selectedIds: string[] | undefined, id: string) =>
  !selectedIds || selectedIds.includes(id);

const ACTIVE_GRANTS_KEY = "discord:import-active-grants";
const GUILDS_TO_LEAVE_KEY = "discord:import-guilds-to-leave";

const importGrantKey = (userId: string, guildId: string) =>
  `discord:import-grant:${userId}:${guildId}`;

const BOT_JOIN_GRACE_SECONDS = 15 * 60;

const activeGrantMember = (userId: string, guildId: string) =>
  `${userId}:${guildId}`;

const botJoinMember = (guildId: string) => `bot-join:${guildId}`;

export async function createDiscordImportGrant(
  userId: string,
  guildId: string,
  grant: DiscordImportGrant,
) {
  await redis.set(
    importGrantKey(userId, guildId),
    JSON.stringify(grant),
    "EX",
    IMPORT_GRANT_TTL_SECONDS,
  );
  await redis.zadd(
    ACTIVE_GRANTS_KEY,
    Date.now() + IMPORT_GRANT_TTL_SECONDS * 1000,
    activeGrantMember(userId, guildId),
  );
  await redis.zrem(ACTIVE_GRANTS_KEY, botJoinMember(guildId));
  if (grant.leaveAfterImport) await redis.sadd(GUILDS_TO_LEAVE_KEY, guildId);
}

export async function markDiscordImportBotJoin(guildId: string) {
  if (!(await hasActiveGrantForGuild(guildId)))
    await redis.zadd(
      ACTIVE_GRANTS_KEY,
      Date.now() + BOT_JOIN_GRACE_SECONDS * 1000,
      botJoinMember(guildId),
    );
  await redis.sadd(GUILDS_TO_LEAVE_KEY, guildId);
}

async function hasActiveGrantForGuild(guildId: string) {
  const activeMembers = await redis.zrangebyscore(
    ACTIVE_GRANTS_KEY,
    Date.now(),
    "+inf",
  );
  return activeMembers.some((member) => member.endsWith(`:${guildId}`));
}

async function leaveGuildIfUnused(guildId: string) {
  if (!(await redis.sismember(GUILDS_TO_LEAVE_KEY, guildId))) return false;
  if (await hasActiveGrantForGuild(guildId)) return false;
  await leaveDiscordGuild(guildId);
  await redis.srem(GUILDS_TO_LEAVE_KEY, guildId);
  return true;
}

export async function leaveAbandonedDiscordImportGuilds() {
  await redis.zremrangebyscore(ACTIVE_GRANTS_KEY, 0, Date.now());

  const guildIds = await redis.smembers(GUILDS_TO_LEAVE_KEY);
  let leftGuildCount = 0;

  for (const guildId of guildIds) {
    try {
      if (await leaveGuildIfUnused(guildId)) leftGuildCount++;
    } catch (error) {
      logger.warn(`Failed to leave imported Discord server ${guildId}`, error);
    }
  }

  return leftGuildCount;
}

export async function hasDiscordImportGrant(userId: string, guildId: string) {
  return (await redis.exists(importGrantKey(userId, guildId))) === 1;
}

export async function consumeDiscordImportGrant(
  userId: string,
  guildId: string,
) {
  const rawGrant = await redis.getdel(importGrantKey(userId, guildId));
  return rawGrant ? (JSON.parse(rawGrant) as DiscordImportGrant) : null;
}

async function uploadImage(buffer: Buffer, key: string, isAnimated: boolean) {
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Body: buffer,
      Key: key,
      ContentType: isAnimated ? "image/gif" : "image/png",
    }),
  );
}

async function uploadGuildIcon(
  guild: DiscordGuild,
  spaceId: bigint,
  scanContext: ImportScanContext,
) {
  const iconUrl = discordGuildIconUrl(guild, IMPORTED_ICON_SIZE);
  if (!iconUrl) return null;

  try {
    const response = await fetch(iconUrl);
    if (!response.ok) return null;

    const buffer = Buffer.from(await response.arrayBuffer());
    await scanImportedImage(buffer, `guild-icon-${guild.id}`, scanContext);
    if (!(await importedImageAllowed(buffer, scanContext))) return null;
    const isAnimated = guild.icon?.startsWith("a_") ?? false;
    const iconHash = generateHash(buffer, isAnimated);
    await uploadImage(
      buffer,
      `icons/spaces/${spaceId}/${iconHash}.${isAnimated ? "gif" : "png"}`,
      isAnimated,
    );
    return iconHash;
  } catch (error) {
    if (error instanceof ContentPolicyRejection) throw error;
    return null;
  }
}

async function uploadExpression(
  download: ExpressionDownload,
  scanContext: ImportScanContext,
) {
  try {
    const response = await fetch(download.url);
    if (!response.ok) return null;

    const buffer = Buffer.from(await response.arrayBuffer());
    await scanImportedImage(buffer, `expression-${download.name}`, scanContext);
    if (!(await importedImageAllowed(buffer, scanContext))) return null;
    const expressionId = BigInt(Snowflake.generate());
    const assetHash = generateHash(buffer, download.isAnimated);
    await uploadImage(
      buffer,
      `expressions/${expressionId}/${assetHash}.${download.isAnimated ? "gif" : "png"}`,
      download.isAnimated,
    );

    return {
      discordId: download.discordId,
      expressionId,
      assetHash,
      name: download.name,
      type: download.type,
    };
  } catch (error) {
    if (error instanceof ContentPolicyRejection) throw error;
    return null;
  }
}

export async function runDiscordImport(options: RunDiscordImportOptions) {
  const { userId, guildId } = options;

  const grant = await consumeDiscordImportGrant(userId, guildId);
  if (!grant) {
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Authorize the Mutualzz bot for this server before importing it",
    );
  }

  let result: Awaited<ReturnType<typeof performDiscordImport>>;
  try {
    result = await performDiscordImport(options);
  } catch (error) {
    await createDiscordImportGrant(userId, guildId, grant);
    throw error;
  }

  await redis.zrem(ACTIVE_GRANTS_KEY, activeGrantMember(userId, guildId));
  fireAndForgetAll([
    {
      label: "discord:import:leave-guild",
      run: () => leaveGuildIfUnused(guildId),
      meta: { guildId, userId },
    },
  ]);

  return result;
}

async function loadImportTarget(targetSpaceId: string, userId: string) {
  const targetSpace = await getSpace(targetSpaceId);
  if (!targetSpace)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");
  if (targetSpace.ownerId !== userId)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Only the space owner can import into it",
    );
  return targetSpace;
}

interface CreateImportedSpaceOptions {
  spaceId: bigint;
  spaceName: string;
  userId: string;
  iconHash: string | null;
  description: string | null;
}

async function createImportedSpace(
  tx: DatabaseTransaction,
  {
    spaceId,
    spaceName,
    userId,
    iconHash,
    description,
  }: CreateImportedSpaceOptions,
) {
  const space = await execNormalized<APISpace | null>(
    tx
      .insert(spacesTable)
      .values({
        id: spaceId,
        name: spaceName,
        ownerId: BigInt(userId),
        icon: iconHash,
        description,
      })
      .returning()
      .then(firstRow),
  );

  const ownerMember = await execNormalized<APISpaceMember | null>(
    tx
      .insert(spaceMembersTable)
      .values({
        spaceId,
        userId: BigInt(userId),
        flags: memberFlags.Owner,
      })
      .returning()
      .then(firstRow),
  );

  const everyoneRole = await execNormalized<APIRole | null>(
    tx
      .insert(rolesTable)
      .values({
        id: spaceId,
        name: "@everyone",
        spaceId,
        flags: roleFlags.Everyone,
        allow:
          permissionFlags.ViewChannel |
          permissionFlags.SendMessages |
          permissionFlags.CreateInvites |
          permissionFlags.Connect |
          permissionFlags.Speak |
          permissionFlags.ReadMessageHistory |
          permissionFlags.AddReactions |
          permissionFlags.AttachFiles |
          permissionFlags.EmbedLinks |
          permissionFlags.CreatePublicThreads |
          permissionFlags.CreatePrivateThreads |
          permissionFlags.SendMessagesInThreads,
      })
      .returning()
      .then(firstRow),
  );

  if (!space || !ownerMember || !everyoneRole) {
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to create space",
    );
  }

  return { space, ownerMember, everyoneRole };
}

async function performDiscordImport({
  userId,
  guildId,
  spaceName,
  targetSpaceId,
  selection = {},
  onProgress = () => undefined,
  ipAddress = "unknown",
}: RunDiscordImportOptions) {
  const scanContext: ImportScanContext = {
    userId,
    ipAddress,
    route: `discord-import:${guildId}`,
    spaceId: targetSpaceId ?? null,
  };

  if (!targetSpaceId && !spaceName)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "A space name is required for a new space",
    );

  const targetSpace = targetSpaceId
    ? await loadImportTarget(targetSpaceId, userId)
    : null;

  onProgress("fetching", 0, 1);

  const [guild, channels, roles, emojis, stickers] = await Promise.all([
    fetchDiscordGuild(guildId),
    fetchDiscordGuildChannels(guildId),
    fetchDiscordGuildRoles(guildId),
    fetchDiscordGuildEmojis(guildId),
    fetchDiscordGuildStickers(guildId),
  ]);

  onProgress("fetching", 1, 1);

  const spaceId = targetSpace
    ? BigInt(targetSpace.id)
    : BigInt(Snowflake.generate());
  const existingExpressions = targetSpace
    ? await db
        .select({ name: expressionsTable.name, type: expressionsTable.type })
        .from(expressionsTable)
        .where(eq(expressionsTable.spaceId, spaceId))
    : [];
  const expressionLimit = MAX_IMPORTED_EXPRESSIONS - existingExpressions.length;
  const takenExpressionNames = new Set(
    existingExpressions.map((expression) =>
      expressionNameKey(expression.type, expression.name),
    ),
  );
  const uniqueExpressionName = (type: ExpressionType, name: string) => {
    let candidate = name;
    for (
      let suffix = 2;
      takenExpressionNames.has(expressionNameKey(type, candidate));
      suffix++
    ) {
      const suffixText = `_${suffix}`;
      candidate = `${name.slice(0, MAX_EXPRESSION_NAME_LENGTH - suffixText.length)}${suffixText}`;
    }
    takenExpressionNames.add(expressionNameKey(type, candidate));
    return candidate;
  };

  const selectedEmojis = emojis.filter((emoji) =>
    isSelected(selection.emojiIds, emoji.id),
  );
  const selectedStickers = stickers.filter(
    (sticker) =>
      isImportableDiscordSticker(sticker) &&
      isSelected(selection.stickerIds, sticker.id),
  );
  const expressionDownloads: ExpressionDownload[] = [
    ...selectedEmojis.map((emoji) => ({
      discordId: emoji.id,
      url: discordEmojiUrl(emoji),
      name: emoji.name.slice(0, MAX_EXPRESSION_NAME_LENGTH),
      type: ExpressionType.Emoji,
      isAnimated: !!emoji.animated,
    })),
    ...selectedStickers.map((sticker) => ({
      discordId: sticker.id,
      url: discordStickerUrl(sticker),
      name: sticker.name.slice(0, MAX_EXPRESSION_NAME_LENGTH),
      type: ExpressionType.Sticker,
      isAnimated: sticker.format_type === DiscordStickerFormat.Gif,
    })),
  ]
    .slice(0, Math.max(expressionLimit, 0))
    .map((download) => ({
      ...download,
      name: uniqueExpressionName(download.type, download.name),
    }));

  let processedExpressionCount = 0;
  onProgress("emojis", 0, expressionDownloads.length);

  const [iconHash, uploadedExpressions] = await Promise.all([
    targetSpace ? null : uploadGuildIcon(guild, spaceId, scanContext),
    Promise.all(
      expressionDownloads.map(async (download) => {
        const uploaded = await uploadExpression(download, scanContext);
        processedExpressionCount++;
        onProgress(
          "emojis",
          processedExpressionCount,
          expressionDownloads.length,
        );
        return uploaded;
      }),
    ).then((results) => results.filter((uploaded) => uploaded !== null)),
  ]);

  const importedEmojiIds = new Map(
    uploadedExpressions
      .filter((uploaded) => uploaded.type === ExpressionType.Emoji)
      .map((uploaded) => [uploaded.discordId, uploaded.expressionId]),
  );

  const result = await db.transaction(async (tx) => {
    onProgress("space", 0, 1);

    const ownerMemberRoles: APIMemberRole[] = [];
    const assignRoleToOwner = async (roleId: bigint) => {
      if (targetSpace) return;
      await tx.insert(spaceMemberRolesTable).values({
        spaceId,
        userId: BigInt(userId),
        roleId,
      });
      ownerMemberRoles.push({
        spaceId: spaceId.toString(),
        userId,
        roleId: roleId.toString(),
      });
    };

    const createdSpace = targetSpace
      ? null
      : await createImportedSpace(tx, {
          spaceId,
          spaceName: spaceName as string,
          userId,
          iconHash,
          description:
            guild.description?.trim().slice(0, MAX_DESCRIPTION_LENGTH) || null,
        });
    const space = targetSpace ?? createdSpace?.space;
    if (!space) {
      throw new HttpException(
        HttpStatusCode.InternalServerError,
        "Failed to create space",
      );
    }
    if (createdSpace) await assignRoleToOwner(spaceId);

    if (targetSpace) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${targetSpace.id}, 1))`,
      );
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${targetSpace.id}:root`}, 0))`,
      );
    }

    const [highestRole] = targetSpace
      ? await tx
          .select({ position: rolesTable.position })
          .from(rolesTable)
          .where(eq(rolesTable.spaceId, spaceId))
          .orderBy(desc(rolesTable.position))
          .limit(1)
      : [];
    const rolePositionOffset = highestRole?.position ?? 0;

    const existingRootChannels = targetSpace
      ? await tx
          .select({
            id: channelsTable.id,
            type: channelsTable.type,
            position: channelsTable.position,
          })
          .from(channelsTable)
          .where(
            and(
              eq(channelsTable.spaceId, spaceId),
              isNull(channelsTable.parentId),
            ),
          )
          .orderBy(asc(channelsTable.position), asc(channelsTable.id))
      : [];

    onProgress("space", 1, 1);

    const sortedRoles = roles
      .filter(
        (role) =>
          role.id !== guildId &&
          !role.managed &&
          isSelected(selection.roleIds, role.id),
      )
      .sort(
        (first, second) =>
          first.position - second.position ||
          Number(BigInt(second.id) - BigInt(first.id)),
      );

    const roleIdMap = new Map<string, bigint>([[guildId, spaceId]]);
    const createdRoles: APIRole[] = createdSpace
      ? [createdSpace.everyoneRole]
      : [];
    onProgress("roles", 0, sortedRoles.length);

    for (const [index, role] of sortedRoles.entries()) {
      const createdRole = await execNormalized<APIRole | null>(
        tx
          .insert(rolesTable)
          .values({
            id: BigInt(Snowflake.generate()),
            spaceId,
            name: role.name.slice(0, 100),
            color: role.color
              ? `#${role.color.toString(16).padStart(6, "0")}`
              : "#99aab5",
            hoist: role.hoist,
            mentionable: role.mentionable,
            position: rolePositionOffset + index + 1,
            allow: mapDiscordPermissions(role.permissions),
          })
          .returning()
          .then(firstRow),
      );

      if (!createdRole) {
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create role",
        );
      }

      createdRoles.push(createdRole);
      roleIdMap.set(role.id, BigInt(createdRole.id));
      await assignRoleToOwner(BigInt(createdRole.id));
      onProgress("roles", index + 1, sortedRoles.length);
    }

    const spaceRoles = await tx
      .select({
        roleId: rolesTable.id,
        allow: rolesTable.allow,
        deny: rolesTable.deny,
      })
      .from(rolesTable)
      .where(eq(rolesTable.spaceId, spaceId));

    const importableChannels = channels.filter(
      (channel) =>
        mapDiscordChannelType(channel.type) !== null &&
        isSelected(selection.channelIds, channel.id),
    );
    const discordCategoryIds = new Set(
      importableChannels
        .filter((channel) => channel.type === DISCORD_CATEGORY_TYPE)
        .map((channel) => channel.id),
    );
    const categoryIdMap = new Map<string, bigint>();
    const createdChannels: APIChannel[] = [];
    onProgress("channels", 0, importableChannels.length);

    const insertChannelOverwrites = async (
      channel: DiscordGuildChannel,
      createdChannelId: bigint,
      category: DiscordGuildChannel | null,
    ) => {
      const channelOverwrites = importedOverwrites(channel, roleIdMap);
      const categoryOverwrites = category
        ? importedOverwrites(category, roleIdMap)
        : null;
      if (
        categoryOverwrites &&
        overwritesMatch(channelOverwrites, categoryOverwrites)
      )
        return [];

      const ownOverwrites = categoryOverwrites
        ? overwritesIgnoringCategory(
            channelOverwrites,
            categoryOverwrites,
            spaceRoles,
            spaceId,
          )
        : channelOverwrites;
      const overwriteRows = ownOverwrites.map((overwrite) => ({
        channelId: createdChannelId,
        spaceId,
        ...overwrite,
      }));

      if (!overwriteRows.length) return [];

      const insertedOverwrites = await execNormalized<
        APIChannelPermissionOverwrite[]
      >(
        tx.insert(channelRoleOverwritesTable).values(overwriteRows).returning(),
      );

      return (insertedOverwrites ?? []).map((overwrite) => ({
        ...overwrite,
        userId: null,
      }));
    };

    const insertForumSetup = async (
      channel: DiscordGuildChannel,
      createdChannelId: bigint,
    ) => {
      const defaultReaction = importedForumEmoji(
        channel.default_reaction_emoji,
        importedEmojiIds,
      );
      await tx.insert(channelForumSettingsTable).values({
        channelId: createdChannelId,
        defaultReactionEmojiId: defaultReaction.emojiId,
        defaultReactionEmojiName: defaultReaction.emojiName,
        defaultSortOrder: discordForumSortsByCreation(channel)
          ? FORUM_SORT_CREATION_DATE
          : FORUM_SORT_LATEST_ACTIVITY,
        defaultLayout: discordForumUsesGallery(channel)
          ? FORUM_LAYOUT_GALLERY
          : FORUM_LAYOUT_LIST,
        defaultThreadRateLimitPerUser: clampSlowmode(
          channel.default_thread_rate_limit_per_user,
        ),
      });

      const tags = importedForumTags(channel, importedEmojiIds);
      if (tags.length)
        await tx.insert(channelForumTagsTable).values(
          tags.map((tag, position) => ({
            id: BigInt(Snowflake.generate()),
            channelId: createdChannelId,
            ...tag,
            position,
          })),
        );
    };

    const insertImportedChannel = async (
      channel: DiscordGuildChannel,
      position: number,
      parentId: bigint | null,
      category: DiscordGuildChannel | null = null,
    ) => {
      const channelType = mapDiscordChannelType(channel.type) as ChannelType;
      const isForum = channelType === ChannelType.Forum;
      const createdChannel = await execNormalized<APIChannel | null>(
        tx
          .insert(channelsTable)
          .values({
            id: BigInt(Snowflake.generate()),
            type: channelType,
            spaceId,
            name: channel.name.slice(0, 100),
            topic:
              channel.topic?.trim().slice(0, CHANNEL_TOPIC_MAX_LENGTH) || null,
            nsfw: channel.nsfw ?? false,
            position,
            parentId,
            rateLimitPerUser:
              channelType === ChannelType.Category
                ? 0
                : clampSlowmode(channel.rate_limit_per_user),
            flags:
              isForum && discordForumRequiresTag(channel)
                ? channelFlags.RequireTag
                : 0n,
          })
          .returning()
          .then(firstRow),
      );

      if (!createdChannel) {
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create channel",
        );
      }

      if (isForum) await insertForumSetup(channel, BigInt(createdChannel.id));

      const overwrites = await insertChannelOverwrites(
        channel,
        BigInt(createdChannel.id),
        category,
      );
      createdChannels.push({ ...createdChannel, overwrites });
      onProgress("channels", createdChannels.length, importableChannels.length);
      return BigInt(createdChannel.id);
    };

    const rootChannels = sortDiscordChannelsForDisplay(
      importableChannels.filter(
        (channel) =>
          !channel.parent_id || !discordCategoryIds.has(channel.parent_id),
      ),
    );

    const existingLooseChannels = existingRootChannels.filter(
      (channel) => channel.type !== ChannelType.Category,
    );
    const existingCategories = existingRootChannels.filter(
      (channel) => channel.type === ChannelType.Category,
    );
    const importedLooseChannels = rootChannels.filter(
      (channel) => channel.type !== DISCORD_CATEGORY_TYPE,
    );
    const importedCategories = rootChannels.filter(
      (channel) => channel.type === DISCORD_CATEGORY_TYPE,
    );

    const firstImportedLoosePosition = existingLooseChannels.length;
    const firstExistingCategoryPosition =
      firstImportedLoosePosition + importedLooseChannels.length;
    const firstImportedCategoryPosition =
      firstExistingCategoryPosition + existingCategories.length;

    const movedExistingChannelIds: string[] = [];
    const existingRootPositions = [
      ...existingLooseChannels.map((channel, index) => ({
        channel,
        position: index,
      })),
      ...existingCategories.map((channel, index) => ({
        channel,
        position: firstExistingCategoryPosition + index,
      })),
    ].sort((first, second) => second.position - first.position);

    for (const { channel, position } of existingRootPositions) {
      if (channel.position === position) continue;
      await tx
        .update(channelsTable)
        .set({ position })
        .where(eq(channelsTable.id, channel.id));
      movedExistingChannelIds.push(channel.id.toString());
    }

    for (const [index, channel] of importedLooseChannels.entries()) {
      await insertImportedChannel(
        channel,
        firstImportedLoosePosition + index,
        null,
      );
    }

    for (const [index, channel] of importedCategories.entries()) {
      const createdCategoryId = await insertImportedChannel(
        channel,
        firstImportedCategoryPosition + index,
        null,
      );
      categoryIdMap.set(channel.id, createdCategoryId);
    }

    for (const [discordCategoryId, createdCategoryId] of categoryIdMap) {
      const category =
        importedCategories.find(
          (channel) => channel.id === discordCategoryId,
        ) ?? null;
      const childChannels = sortDiscordChannelsForDisplay(
        importableChannels.filter(
          (channel) => channel.parent_id === discordCategoryId,
        ),
      );

      for (const [index, channel] of childChannels.entries()) {
        await insertImportedChannel(
          channel,
          index,
          createdCategoryId,
          category,
        );
      }
    }

    onProgress("finishing", 0, 1);

    const createdExpressions: APIExpression[] = [];
    for (const uploadedExpression of uploadedExpressions) {
      const createdExpression = await execNormalized<APIExpression | null>(
        tx
          .insert(expressionsTable)
          .values({
            id: uploadedExpression.expressionId,
            spaceId,
            authorId: BigInt(userId),
            name: uploadedExpression.name,
            type: uploadedExpression.type,
            assetHash: uploadedExpression.assetHash,
          })
          .returning()
          .then(firstRow),
      );
      if (createdExpression) createdExpressions.push(createdExpression);
    }

    await tx
      .insert(spaceDiscordImportsTable)
      .values({
        spaceId,
        discordGuildId: BigInt(guildId),
        guildName: guild.name,
        importedById: BigInt(userId),
      })
      .onConflictDoUpdate({
        target: [
          spaceDiscordImportsTable.spaceId,
          spaceDiscordImportsTable.discordGuildId,
        ],
        set: {
          guildName: guild.name,
          importedById: BigInt(userId),
          lastImportedAt: sql`now()`,
        },
      });

    if (!createdSpace) {
      return {
        space,
        ownerMember: null,
        movedExistingChannelIds,
        channels: createdChannels,
        roles: createdRoles,
        expressions: createdExpressions,
        settings: null,
        inviteCode: null,
      };
    }

    const categoryPositions = new Map(
      createdChannels
        .filter((channel) => channel.type === ChannelType.Category)
        .map((channel) => [String(channel.id), channel.position ?? 0]),
    );
    const systemChannelId = firstTextChannelId(
      createdChannels,
      categoryPositions,
    );
    const spaceWithSystemChannel = systemChannelId
      ? ((await execNormalized<APISpace | null>(
          tx
            .update(spacesTable)
            .set({ systemChannelId })
            .where(eq(spacesTable.id, spaceId))
            .returning()
            .then(firstRow),
        )) ?? space)
      : space;

    const inviteCode = Snowflake.generate().slice(-8);
    await tx.insert(invitesTable).values({
      code: inviteCode,
      type: InviteType.Space,
      spaceId,
      inviterId: BigInt(userId),
    });

    const settings = await execNormalized<APIUserSettings | null>(
      tx
        .insert(userSettingsTable)
        .values({
          userId: BigInt(userId),
          spacePositions: [spaceId],
        })
        .onConflictDoUpdate({
          target: userSettingsTable.userId,
          set: {
            spacePositions: sql`array_prepend(${spaceId}, COALESCE(${userSettingsTable.spacePositions}, ARRAY[]::bigint[]))`,
          },
        })
        .returning()
        .then(firstRow),
    );

    return {
      space: spaceWithSystemChannel,
      ownerMember: { ...createdSpace.ownerMember, roles: ownerMemberRoles },
      movedExistingChannelIds,
      channels: createdChannels,
      roles: createdRoles,
      expressions: createdExpressions,
      settings,
      inviteCode,
    };
  });

  onProgress("finishing", 1, 1);

  const importCounts = {
    importedExpressionCount: result.expressions.length,
    skippedExpressionCount:
      selectedEmojis.length +
      selectedStickers.length -
      result.expressions.length,
  };

  for (const channel of result.channels)
    void setCache("channel", channel.id, channel);
  for (const expression of result.expressions)
    void setCache("expression", expression.id, expression);

  if (!result.ownerMember) {
    await Promise.all([
      invalidateCache("spaceHydrated", result.space.id),
      ...result.movedExistingChannelIds.map((channelId) =>
        deleteCache("channel", channelId),
      ),
    ]);
    fireAndForgetAll([
      {
        label: "event:DiscordImport (existing space)",
        run: async () => {
          const hydratedSpace = await getSpaceHydrated(result.space.id);
          if (hydratedSpace)
            await emitEvent({
              event: "SpaceUpdate",
              space_id: result.space.id,
              data: hydratedSpace,
            });

          const movedChannels = (
            await Promise.all(
              result.movedExistingChannelIds.map((channelId) =>
                getChannel(channelId),
              ),
            )
          ).filter((channel) => channel !== null);
          if (movedChannels.length)
            await emitEvent({
              event: "ChannelUpdateBulk",
              space_id: result.space.id,
              data: movedChannels,
            });

          for (const expression of result.expressions)
            await emitEvent({
              event: "ExpressionCreate",
              space_id: result.space.id,
              data: expression,
            });
        },
        meta: { spaceId: result.space.id, userId },
      },
    ]);

    return { space: result.space, inviteCode: null, ...importCounts };
  }

  const ownerMember = result.ownerMember;
  const fullSpace: APISpace = {
    ...result.space,
    channels: result.channels.map((channel) => ({
      ...channel,
      space: result.space,
    })),
    roles: result.roles,
    expressions: result.expressions,
    members: [ownerMember],
  };

  void setCache("space", result.space.id, result.space);
  void setCache("spaceMember", `${result.space.id}:${userId}`, ownerMember);
  if (result.settings) void setCache("userSettings", userId, result.settings);

  fireAndForgetAll([
    {
      label: "event:DiscordImport",
      run: async () => {
        await emitEvent({
          event: "SpaceCreate",
          user_id: userId,
          data: fullSpace,
        });

        if (result.settings)
          await emitEvent({
            event: "UserSettingsUpdate",
            user_id: userId,
            data: result.settings,
          });
      },
      meta: { spaceId: result.space.id, userId },
    },
  ]);

  return {
    space: result.space,
    inviteCode: result.inviteCode,
    ...importCounts,
  };
}
