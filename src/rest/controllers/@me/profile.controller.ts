import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { setCache } from "@mutualzz/cache";
import {
  db,
  toPublicUser,
  userProfilesTable,
  userProfileVersionsTable,
  usersTable,
} from "@mutualzz/database";
import type {
  APIPrivateUser,
  APIProfileBlock,
  APIProfileMusic,
  APIProfileLinkTitle,
  APIProfileMusicArtistTracks,
  APIProfileMusicSearchResult,
  APIProfileTheme,
  APIDisplayNameStyle,
  APIUserProfile,
  APIUserProfileSnapshot,
  APIUserProfileVersion,
  APIBadgeSettings,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  buildEmbed,
  bucketName,
  cleanupOrphanedProfileAssets,
  loadUserAssetKeepSources,
  markProfileAssetPending,
  ensureProfileImage,
  profileFontKey,
  lookupItunesArtistTracks,
  lookupItunesTrack,
  emitEvent,
  emitUserUpdate,
  execNormalized,
  fireAndForget,
  fireAndForgetAll,
  generateHash,
  resolveUserIdentifier,
  s3Client,
  hydrateUserProfileMusicPreviews,
  resolveSearchTrackPreviewUrl,
  fetchSpotifyTitle,
  searchItunesArtists,
  searchItunesTracks,
  toProfileMusicFromItunesTrack,
  assertUserVisible,
  resolveTypingEmojis,
  isBotAccount,
} from "@mutualzz/util";
import {
  isProfileConfigured,
  mapUserProfileRow,
  type UserProfileRow,
} from "../../../util/profileAssets.ts";
import {
  fontExtFromFile,
  fontFileValidator,
  imageFileValidator,
  profileMusicFileValidator,
  validateProfileAssetUpload,
  validateProfileGet,
  validateProfileMusicPreview,
  validateProfileLinkTitle,
  validateProfileMusicArtistTracks,
  validateProfileMusicSearch,
  validateProfileUpdate,
  validateProfileVersionDelete,
} from "@mutualzz/validators";
import { and, desc, eq, inArray } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { NextFunction, Request, Response } from "express";
import {
  assertFontIdsUsable,
  collectFontIds,
} from "../../../util/fontRefAccess.ts";
import sharp from "sharp";
import {
  areFriends,
  assertCanViewUserProfile,
} from "@mutualzz/util/privacy.ts";
import { normalizeBadgeSettings } from "@mutualzz/bitfield";
import {
  filterMobileLayoutForBlocks,
  normalizeMobileLayout,
} from "../../../util/profileMobileLayout.ts";

const FONT_CONTENT_TYPES: Record<"woff2" | "woff" | "ttf" | "otf", string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

const toAPIUserProfile = mapUserProfileRow;

export const PROFILE_VERSION_LIMIT = 10;

interface VisibilityScopedBlock {
  hidden?: boolean;
  visibility?: APIProfileBlock["visibility"];
}

const isBlockOnlyMe = (block: VisibilityScopedBlock) =>
  !!block.hidden || block.visibility === "nobody";

export const filterBlocksForViewer = async <
  Block extends VisibilityScopedBlock,
>(
  blocks: Block[],
  ownerId: string,
  viewerId: string | undefined,
): Promise<Block[]> => {
  const publicBlocks = blocks.filter((block) => !isBlockOnlyMe(block));
  if (!publicBlocks.some((block) => block.visibility === "friends")) {
    return publicBlocks;
  }

  const viewerIsFriend = viewerId ? await areFriends(ownerId, viewerId) : false;
  return viewerIsFriend
    ? publicBlocks
    : publicBlocks.filter((block) => block.visibility !== "friends");
};

const toProfileSnapshot = (
  row: UserProfileRow,
  pronouns: string | null,
): APIUserProfileSnapshot => {
  const profile = mapUserProfileRow(row, pronouns);
  return {
    backgroundColor: profile.backgroundColor,
    backgroundImage: profile.backgroundImage,
    backgroundImageFit: profile.backgroundImageFit,
    banner: profile.banner,
    bio: profile.bio,
    pronouns: profile.pronouns,
    pageFontFamily: profile.pageFontFamily,
    theme: profile.theme,
    displayNameStyle: profile.displayNameStyle,
    typingEmojis: profile.typingEmojis,
    typingEmojiAnimation: profile.typingEmojiAnimation,
    typingText: profile.typingText,
    badgeSettings: profile.badgeSettings,
    profileMusic: profile.profileMusic,
    blocks: profile.blocks,
    mobileLayout: profile.mobileLayout,
  };
};

const recordProfileVersion = async (
  userId: string,
  snapshot: APIUserProfileSnapshot,
  savedAt: Date,
): Promise<APIUserProfileSnapshot[]> => {
  await db.insert(userProfileVersionsTable).values({
    userId: BigInt(userId),
    snapshot,
    savedAt,
  });

  const staleVersions = await db
    .select({ id: userProfileVersionsTable.id })
    .from(userProfileVersionsTable)
    .where(eq(userProfileVersionsTable.userId, BigInt(userId)))
    .orderBy(
      desc(userProfileVersionsTable.savedAt),
      desc(userProfileVersionsTable.id),
    )
    .offset(PROFILE_VERSION_LIMIT);

  if (staleVersions.length === 0) return [];

  const removedVersions = await db
    .delete(userProfileVersionsTable)
    .where(
      inArray(
        userProfileVersionsTable.id,
        staleVersions.map((version) => version.id),
      ),
    )
    .returning({ snapshot: userProfileVersionsTable.snapshot });

  return removedVersions.map((version) => version.snapshot);
};

const loadProfileVersions = (userId: string) =>
  db
    .select()
    .from(userProfileVersionsTable)
    .where(eq(userProfileVersionsTable.userId, BigInt(userId)))
    .orderBy(
      desc(userProfileVersionsTable.savedAt),
      desc(userProfileVersionsTable.id),
    )
    .limit(PROFILE_VERSION_LIMIT);

const emptyProfile = (
  userId: string,
  pronouns?: string | null,
): APIUserProfile => ({
  userId,
  configured: false,
  backgroundColor: null,
  backgroundImage: null,
  backgroundImageFit: null,
  banner: null,
  bio: null,
  pronouns: pronouns ?? null,
  pageFontFamily: null,
  theme: null,
  displayNameStyle: null,
  typingEmojis: null,
  typingEmojiAnimation: null,
  typingText: null,
  badgeSettings: null,
  profileMusic: null,
  blocks: [],
  mobileLayout: [],
  updatedAt: new Date(),
});

const isConfigured = isProfileConfigured;

export const resolveProfileMusic = async (input: {
  profileMusicUrl?: string | null;
  profileMusicTrackId?: string | null;
  profileMusicTrackSource?: "itunes" | null;
  profileMusicTitle?: string | null;
  profileMusicAuthorName?: string | null;
}): Promise<APIProfileMusic | null> => {
  if (input.profileMusicTrackId) {
    const track = await lookupItunesTrack(input.profileMusicTrackId).catch(
      () => null,
    );
    if (!track)
      throw new HttpException(HttpStatusCode.BadRequest, "Track not found");

    return toProfileMusicFromItunesTrack(track);
  }

  const ref = input.profileMusicUrl;
  if (!ref) return null;

  if (/^[a-f0-9_]+$/i.test(ref)) {
    return {
      url: ref,
      audioHash: ref,
      title: input.profileMusicTitle?.trim() || "Profile music",
      authorName: input.profileMusicAuthorName?.trim() || null,
    };
  }

  const embed = await buildEmbed(ref);
  if (!embed?.spotify && !embed?.youtube && !embed?.apple) {
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Profile music must be a searched track, MP3 upload, or YouTube / Apple Music link",
    );
  }

  return {
    url: ref,
    title: embed.title ?? null,
    image: embed.image ?? null,
    authorName: embed.author?.name ?? null,
    previewUrl: null,
    spotify: embed.spotify,
    youtube: embed.youtube,
    apple: embed.apple,
  };
};

export default class ProfileController {
  private static async sendProfile(
    res: Response,
    userId: string,
    pronouns?: string | null,
    includeHiddenBlocks?: boolean,
    viewerId?: string,
  ) {
    const profile = await execNormalized<
      typeof userProfilesTable.$inferSelect | null
    >(
      db.query.userProfilesTable.findFirst({
        where: eq(userProfilesTable.userId, BigInt(userId)),
      }),
    );

    if (!profile) {
      return res
        .status(HttpStatusCode.Success)
        .json(emptyProfile(userId, pronouns ?? null));
    }

    const apiProfile = await hydrateUserProfileMusicPreviews(
      toAPIUserProfile(profile, pronouns ?? null),
    );
    let visibleProfile = apiProfile;
    if (!includeHiddenBlocks) {
      const visibleBlocks = await filterBlocksForViewer(
        apiProfile.blocks,
        userId,
        viewerId,
      );
      visibleProfile = {
        ...apiProfile,
        blocks: visibleBlocks,
        mobileLayout: filterMobileLayoutForBlocks(
          apiProfile.mobileLayout ?? [],
          visibleBlocks,
        ),
      };
    }

    return res.status(HttpStatusCode.Success).json(visibleProfile);
  }

  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { identifier } = validateProfileGet.parse(req.params);

      const user = await resolveUserIdentifier(identifier);
      if (!user)
        throw new HttpException(HttpStatusCode.NotFound, "User not found");

      const viewerId = req.user?.id;

      if (viewerId && String(viewerId) !== String(user.id)) {
        await assertUserVisible(viewerId, user.id);
      }

      await assertCanViewUserProfile(viewerId, user.id);

      const isOwner = !!viewerId && String(viewerId) === String(user.id);

      return ProfileController.sendProfile(
        res,
        user.id,
        user.pronouns ?? null,
        isOwner,
        viewerId ? String(viewerId) : undefined,
      );
    } catch (err) {
      next(err);
    }
  }

  static async getMe(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");
      }

      return ProfileController.sendProfile(
        res,
        String(req.user.id),
        req.user.pronouns ?? null,
        true,
      );
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const body = validateProfileUpdate.parse(req.body);

      if (body.blocks.length && isBotAccount(user))
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Bots can't have profile blocks",
        );

      const existing = await execNormalized<
        typeof userProfilesTable.$inferSelect | null
      >(
        db.query.userProfilesTable.findFirst({
          where: eq(userProfilesTable.userId, BigInt(user.id)),
        }),
      );

      await assertFontIdsUsable(
        user.id,
        collectFontIds(body),
        collectFontIds(existing),
      );

      const profileMusicSent =
        body.profileMusicUrl !== undefined ||
        body.profileMusicTrackId !== undefined;

      const profileMusic = profileMusicSent
        ? await resolveProfileMusic({
            profileMusicUrl: body.profileMusicUrl,
            profileMusicTrackId: body.profileMusicTrackId,
            profileMusicTrackSource: body.profileMusicTrackSource ?? null,
            profileMusicTitle: body.profileMusicTitle ?? null,
            profileMusicAuthorName: body.profileMusicAuthorName ?? null,
          })
        : (existing?.profileMusic ?? null);

      const normalizedBlocks = body.blocks.map((block) => {
        if (block.type === "draw") {
          return {
            ...block,
            svgData: block.svgData ?? null,
            paths: block.paths ?? null,
            backgroundColor: block.backgroundColor ?? null,
          };
        }

        return block;
      });

      const savedBlocks = normalizedBlocks;
      const requestedMobileLayout =
        body.mobileLayout ?? existing?.mobileLayout ?? [];

      const pronouns =
        body.pronouns === undefined ? (user.pronouns ?? null) : body.pronouns;

      const backgroundImageFit =
        body.backgroundImageFit === undefined
          ? (existing?.backgroundImageFit ?? null)
          : body.backgroundImageFit;

      const payload = {
        backgroundColor: body.backgroundColor ?? null,
        backgroundImage: body.backgroundImage ?? null,
        backgroundImageFit: body.backgroundImage ? backgroundImageFit : null,
        banner: body.banner ?? null,
        bio: body.bio ?? null,
        pageFontFamily: body.pageFontFamily ?? null,
        theme:
          body.theme === undefined
            ? (existing?.theme ?? null)
            : (body.theme as APIProfileTheme | null),
        displayNameStyle:
          body.displayNameStyle === undefined
            ? (existing?.displayNameStyle ?? null)
            : (body.displayNameStyle as APIDisplayNameStyle | null),
        typingEmojis:
          body.typingEmojis === undefined
            ? (existing?.typingEmojis ?? null)
            : await resolveTypingEmojis(user.id, body.typingEmojis, null),
        typingEmojiAnimation:
          body.typingEmojiAnimation === undefined
            ? (existing?.typingEmojiAnimation ?? null)
            : body.typingEmojiAnimation,
        typingText:
          body.typingText === undefined
            ? (existing?.typingText ?? null)
            : body.typingText,
        badgeSettings:
          body.badgeSettings === undefined
            ? (existing?.badgeSettings ?? null)
            : normalizeBadgeSettings(body.badgeSettings),
        profileMusic,
        blocks: savedBlocks,
        mobileLayout: normalizeMobileLayout(savedBlocks, requestedMobileLayout),
        configured: isConfigured({
          blocks: savedBlocks,
          backgroundColor: body.backgroundColor ?? null,
          backgroundImage: body.backgroundImage ?? null,
          banner: body.banner ?? null,
          bio: body.bio ?? null,
          pronouns,
          profileMusic,
        }),
        updatedAt: new Date(),
      };

      const updated = await execNormalized<
        typeof userProfilesTable.$inferSelect | null
      >(
        db
          .insert(userProfilesTable)
          .values({
            userId: BigInt(user.id),
            ...payload,
          })
          .onConflictDoUpdate({
            target: userProfilesTable.userId,
            set: payload,
          })
          .returning()
          .then((rows) => rows[0] ?? null),
      );

      if (!updated) {
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update profile",
        );
      }

      const previousSnapshot = existing
        ? toProfileSnapshot(existing, user.pronouns ?? null)
        : null;
      const prunedSnapshots =
        existing &&
        previousSnapshot &&
        !isDeepStrictEqual(
          previousSnapshot,
          toProfileSnapshot(updated, pronouns),
        )
          ? await recordProfileVersion(
              user.id,
              previousSnapshot,
              new Date(existing.updatedAt),
            )
          : [];

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({
            pronouns,
            displayNameStyle: payload.displayNameStyle,
            typingEmojis: payload.typingEmojis,
            typingEmojiAnimation: payload.typingEmojiAnimation,
            typingText: payload.typingText,
            badgeSettings: payload.badgeSettings,
          })
          .where(eq(usersTable.id, BigInt(user.id)))
          .returning()
          .then((rows) => rows[0] ?? null),
      );

      if (!updatedUser) {
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update pronouns",
        );
      }

      const publicUser = toPublicUser(updatedUser);

      const apiProfile = await hydrateUserProfileMusicPreviews(
        toAPIUserProfile(updated, pronouns),
      );

      res.status(HttpStatusCode.Success).json(apiProfile);

      fireAndForgetAll([
        {
          label: "event:UserProfileUpdate",
          run: () =>
            emitEvent({
              event: "UserProfileUpdate",
              user_id: user.id,
              data: apiProfile,
            }),
          meta: { userId: user.id },
        },
        {
          label: "event:UserUpdate",
          run: () => emitUserUpdate(updatedUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:user",
          run: () => setCache("user", user.id, publicUser),
          meta: { userId: user.id },
        },
        {
          label: "cache:update:authUser",
          run: () => setCache("authUser", user.id, updatedUser),
          meta: { userId: user.id },
        },
      ]);

      fireAndForget(
        async () => {
          await cleanupOrphanedProfileAssets(
            user.id,
            [existing, ...prunedSnapshots],
            [payload, ...(await loadUserAssetKeepSources(user.id))],
          );
        },
        {
          label: "profile:cleanupOrphanedAssets",
          meta: { userId: user.id },
        },
      );
    } catch (err) {
      next(err);
    }
  }

  static async getVersions(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const rows = await loadProfileVersions(user.id);

      const versions: APIUserProfileVersion[] = rows.map((row) => ({
        id: String(row.id),
        savedAt: row.savedAt,
        profile: row.snapshot,
      }));

      return res.status(HttpStatusCode.Success).json(versions);
    } catch (err) {
      next(err);
    }
  }

  static async deleteVersion(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { versionId } = validateProfileVersionDelete.parse(req.params);

      const removedVersions = await db
        .delete(userProfileVersionsTable)
        .where(
          and(
            eq(userProfileVersionsTable.id, Number(versionId)),
            eq(userProfileVersionsTable.userId, BigInt(user.id)),
          ),
        )
        .returning({ snapshot: userProfileVersionsTable.snapshot });

      if (removedVersions.length === 0) {
        throw new HttpException(HttpStatusCode.NotFound, "Version not found");
      }

      res.status(HttpStatusCode.NoContent).send();

      fireAndForget(
        async () => {
          await cleanupOrphanedProfileAssets(
            user.id,
            removedVersions.map((version) => version.snapshot),
            await loadUserAssetKeepSources(user.id),
          );
        },
        {
          label: "profile:cleanupDeletedVersionAssets",
          meta: { userId: user.id },
        },
      );
    } catch (err) {
      next(err);
    }
  }

  static async searchMusic(req: Request, res: Response, next: NextFunction) {
    try {
      const { q, limit } = validateProfileMusicSearch.parse(req.query);

      const [tracks, artists] = await Promise.all([
        searchItunesTracks(q, limit),
        searchItunesArtists(q).catch(() => []),
      ]);

      const result: APIProfileMusicSearchResult = { tracks, artists };
      return res.status(HttpStatusCode.Success).json(result);
    } catch (err) {
      next(err);
    }
  }

  static async getLinkTitle(req: Request, res: Response, next: NextFunction) {
    try {
      const { url } = validateProfileLinkTitle.parse(req.query);
      const result: APIProfileLinkTitle = {
        title: await fetchSpotifyTitle(url),
      };
      return res.status(HttpStatusCode.Success).json(result);
    } catch (err) {
      next(err);
    }
  }

  static async getMusicArtistTracks(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { artistId } = validateProfileMusicArtistTracks.parse(req.params);
      const tracks = await lookupItunesArtistTracks(artistId);

      const result: APIProfileMusicArtistTracks = { tracks };
      return res.status(HttpStatusCode.Success).json(result);
    } catch (err) {
      next(err);
    }
  }

  static async previewMusic(req: Request, res: Response, next: NextFunction) {
    try {
      const { source, id } = validateProfileMusicPreview.parse(req.query);
      const previewUrl = await resolveSearchTrackPreviewUrl(source, id);
      if (!previewUrl) {
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Preview not available for this track",
        );
      }
      return res.status(HttpStatusCode.Success).json({ previewUrl });
    } catch (err) {
      next(err);
    }
  }

  static async uploadAsset(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      if (!req.file) {
        throw new HttpException(HttpStatusCode.BadRequest, "No file uploaded");
      }

      const { type } = validateProfileAssetUpload.parse(req.query);

      switch (type) {
        case "music": {
          const file = profileMusicFileValidator.parse(req.file);
          const hash = generateHash(file.buffer, false);
          const key = `profiles/${user.id}/music/${hash}.mp3`;

          try {
            await s3Client.send(
              new GetObjectCommand({
                Bucket: bucketName,
                Key: key,
              }),
            );
          } catch {
            await s3Client.send(
              new PutObjectCommand({
                Bucket: bucketName,
                Body: file.buffer,
                Key: key,
                ContentType: "audio/mpeg",
              }),
            );
          }

          await markProfileAssetPending(user.id, "music", hash);
          return res.status(HttpStatusCode.Success).json({ hash });
        }

        case "font": {
          const file = fontFileValidator.parse(req.file);
          const ext = fontExtFromFile(file);
          const hash = generateHash(file.buffer, false);
          const key = profileFontKey(user.id, hash, ext);

          try {
            await s3Client.send(
              new GetObjectCommand({
                Bucket: bucketName,
                Key: key,
              }),
            );
          } catch {
            await s3Client.send(
              new PutObjectCommand({
                Bucket: bucketName,
                Body: file.buffer,
                Key: key,
                ContentType: FONT_CONTENT_TYPES[ext],
              }),
            );
          }

          await markProfileAssetPending(user.id, "font", `${hash}.${ext}`);

          const displayName = file.originalname
            .replace(/\.(woff2|woff|ttf|otf)$/i, "")
            .trim();

          return res.status(HttpStatusCode.Success).json({
            hash,
            fontFamily: `font:${hash}.${ext}`,
            displayName: displayName || "Custom font",
          });
        }

        case "banner":
        case "background":
        case "image": {
          const file = imageFileValidator.parse({
            ...req.file,
            mimetype:
              req.file.mimetype === "image/jpg"
                ? "image/jpeg"
                : req.file.mimetype,
          });

          const isGif = file.mimetype === "image/gif";
          let buffer: Buffer | Uint8Array = file.buffer;

          if (!isGif) {
            buffer = await sharp(buffer).png().toBuffer();
          }

          const hash = await ensureProfileImage(user.id, buffer, isGif);
          await markProfileAssetPending(user.id, "image", hash);

          return res.status(HttpStatusCode.Success).json({ hash });
        }
      }
    } catch (err) {
      next(err);
    }
  }
}
