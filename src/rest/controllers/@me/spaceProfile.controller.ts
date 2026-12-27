import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  db,
  spaceMemberProfilesTable,
  spaceMemberProfileVersionsTable,
  spaceMembersTable,
} from "@mutualzz/database";
import type {
  APIDisplayNameStyle,
  APIProfileBlock,
  APIProfileTheme,
  APISpaceMemberProfile,
  APISpaceMemberProfileSaveResult,
  APISpaceMemberProfileSnapshot,
  APISpaceMemberProfileUpdateEvent,
  APISpaceMemberProfileVersion,
  Snowflake,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  assertUserVisible,
  cleanupOrphanedProfileAssets,
  emitEvent,
  execNormalized,
  fireAndForget,
  fireAndForgetAll,
  getMember,
  hydrateSpaceProfileMusicPreviews,
  loadUserAssetKeepSources,
  requireSpacePermissions,
  toSpaceProfileAssetSource,
  resolveTypingEmojis,
} from "@mutualzz/util";
import { assertCanViewUserProfile } from "@mutualzz/util/privacy.ts";
import { normalizeBadgeSettings } from "@mutualzz/bitfield";
import {
  validateSpaceProfileMemberParams,
  validateSpaceProfileParams,
  validateSpaceProfileUpdate,
  validateSpaceProfileVersionDelete,
} from "@mutualzz/validators";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  assertFontIdsUsable,
  collectFontIds,
} from "../../../util/fontRefAccess.ts";
import { isDeepStrictEqual } from "node:util";
import {
  filterBlocksForViewer,
  PROFILE_VERSION_LIMIT,
  resolveProfileMusic,
} from "./profile.controller.ts";
import {
  filterMobileLayoutForBlocks,
  normalizeMobileLayout,
} from "../../../util/profileMobileLayout.ts";
import { enforceAutoMod } from "@mutualzz/util/automod/enforce.ts";

type SpaceProfileRow = typeof spaceMemberProfilesTable.$inferSelect;

type MemberProfileFields = Pick<
  typeof spaceMembersTable.$inferSelect,
  "nickname" | "avatar" | "banner" | "bio" | "pronouns"
>;

const spaceProfileFilter = (spaceId: Snowflake, userId: Snowflake) =>
  and(
    eq(spaceMemberProfilesTable.spaceId, BigInt(spaceId)),
    eq(spaceMemberProfilesTable.userId, BigInt(userId)),
  );

const spaceMemberFilter = (spaceId: Snowflake, userId: Snowflake) =>
  and(
    eq(spaceMembersTable.spaceId, BigInt(spaceId)),
    eq(spaceMembersTable.userId, BigInt(userId)),
  );

const spaceVersionFilter = (spaceId: Snowflake, userId: Snowflake) =>
  and(
    eq(spaceMemberProfileVersionsTable.spaceId, BigInt(spaceId)),
    eq(spaceMemberProfileVersionsTable.userId, BigInt(userId)),
  );

const loadSpaceProfile = (spaceId: Snowflake, userId: Snowflake) =>
  execNormalized<SpaceProfileRow | null>(
    db.query.spaceMemberProfilesTable
      .findFirst({ where: spaceProfileFilter(spaceId, userId) })
      .then((row) => row ?? null),
  );

const loadMemberProfileFields = (spaceId: Snowflake, userId: Snowflake) =>
  db.query.spaceMembersTable
    .findFirst({
      columns: {
        nickname: true,
        avatar: true,
        banner: true,
        bio: true,
        pronouns: true,
      },
      where: spaceMemberFilter(spaceId, userId),
    })
    .then((row) => row ?? null);

const toAPISpaceProfile = (row: SpaceProfileRow): APISpaceMemberProfile => ({
  spaceId: String(row.spaceId),
  userId: String(row.userId),
  backgroundColor: row.backgroundColor,
  backgroundImage: row.backgroundImage,
  backgroundImageFit: row.backgroundImageFit ?? null,
  pageFontFamily: row.pageFontFamily,
  theme: row.theme,
  displayNameStyle: row.displayNameStyle,
  typingEmojis: row.typingEmojis ?? null,
  typingEmojiAnimation: row.typingEmojiAnimation ?? null,
  typingText: row.typingText ?? null,
  badgeSettings: row.badgeSettings,
  profileMusic: row.profileMusic,
  blocks: row.blocks,
  mobileLayout: row.mobileLayout,
  updatedAt: new Date(row.updatedAt),
});

const emptySpaceProfile = (
  spaceId: Snowflake,
  userId: Snowflake,
): APISpaceMemberProfile => ({
  spaceId: String(spaceId),
  userId: String(userId),
  backgroundColor: null,
  backgroundImage: null,
  backgroundImageFit: null,
  pageFontFamily: null,
  theme: null,
  displayNameStyle: null,
  typingEmojis: null,
  typingEmojiAnimation: null,
  typingText: null,
  badgeSettings: null,
  profileMusic: null,
  blocks: null,
  mobileLayout: null,
  updatedAt: new Date(),
});

const toSpaceProfileSnapshot = (
  profile: Omit<SpaceProfileRow, "spaceId" | "userId" | "updatedAt"> | null,
  memberFields: MemberProfileFields,
): APISpaceMemberProfileSnapshot => ({
  backgroundColor: profile?.backgroundColor ?? null,
  backgroundImage: profile?.backgroundImage ?? null,
  backgroundImageFit: profile?.backgroundImageFit ?? null,
  pageFontFamily: profile?.pageFontFamily ?? null,
  theme: profile?.theme ?? null,
  displayNameStyle: profile?.displayNameStyle ?? null,
  typingEmojis: profile?.typingEmojis ?? null,
  typingEmojiAnimation: profile?.typingEmojiAnimation ?? null,
  typingText: profile?.typingText ?? null,
  badgeSettings: profile?.badgeSettings ?? null,
  profileMusic: profile?.profileMusic ?? null,
  blocks: profile?.blocks ?? null,
  mobileLayout: profile?.mobileLayout ?? null,
  nickname: memberFields.nickname,
  avatar: memberFields.avatar,
  banner: memberFields.banner,
  bio: memberFields.bio,
  pronouns: memberFields.pronouns,
});

const recordSpaceProfileVersion = async (
  spaceId: Snowflake,
  userId: Snowflake,
  snapshot: APISpaceMemberProfileSnapshot,
  savedAt: Date,
): Promise<APISpaceMemberProfileSnapshot[]> => {
  await db.insert(spaceMemberProfileVersionsTable).values({
    spaceId: BigInt(spaceId),
    userId: BigInt(userId),
    snapshot,
    savedAt,
  });

  const staleVersions = await db
    .select({ id: spaceMemberProfileVersionsTable.id })
    .from(spaceMemberProfileVersionsTable)
    .where(spaceVersionFilter(spaceId, userId))
    .orderBy(
      desc(spaceMemberProfileVersionsTable.savedAt),
      desc(spaceMemberProfileVersionsTable.id),
    )
    .offset(PROFILE_VERSION_LIMIT);

  if (staleVersions.length === 0) return [];

  const removedVersions = await db
    .delete(spaceMemberProfileVersionsTable)
    .where(
      inArray(
        spaceMemberProfileVersionsTable.id,
        staleVersions.map((version) => version.id),
      ),
    )
    .returning({ snapshot: spaceMemberProfileVersionsTable.snapshot });

  return removedVersions.map((version) => version.snapshot);
};

const normalizeSpaceBlocks = (blocks: APIProfileBlock[]) =>
  blocks.map((block) => {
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

export default class SpaceProfileController {
  static async getMine(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceProfileParams.parse(req.params);

      const [{ space }, profile] = await Promise.all([
        requireSpacePermissions({
          spaceId,
          userId: user.id,
          needed: [],
        }),
        loadSpaceProfile(spaceId, user.id),
      ]);

      const apiProfile = profile
        ? await hydrateSpaceProfileMusicPreviews(toAPISpaceProfile(profile))
        : emptySpaceProfile(space.id, user.id);

      return res.status(HttpStatusCode.Success).json(apiProfile);
    } catch (err) {
      next(err);
    }
  }

  static async getForMember(req: Request, res: Response, next: NextFunction) {
    try {
      const viewerId = String(req.user.id);
      const { spaceId, userId } = validateSpaceProfileMemberParams.parse(
        req.params,
      );

      const { space } = await requireSpacePermissions({
        spaceId,
        userId: viewerId,
        needed: [],
      });

      const isOwner = viewerId === String(userId);
      if (!isOwner) await assertUserVisible(viewerId, userId);
      await assertCanViewUserProfile(viewerId, userId);

      const targetIsMember = await getMember(space.id, userId, true);
      if (!targetIsMember)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      const profile = await loadSpaceProfile(space.id, userId);
      if (!profile) {
        return res
          .status(HttpStatusCode.Success)
          .json(emptySpaceProfile(space.id, userId));
      }

      const apiProfile = await hydrateSpaceProfileMusicPreviews(
        toAPISpaceProfile(profile),
      );
      const blocks =
        apiProfile.blocks && !isOwner
          ? await filterBlocksForViewer(
              apiProfile.blocks,
              String(userId),
              viewerId,
            )
          : apiProfile.blocks;

      const mobileLayout =
        apiProfile.mobileLayout && blocks
          ? filterMobileLayoutForBlocks(apiProfile.mobileLayout, blocks)
          : null;

      const visibleProfile = {
        ...apiProfile,
        blocks,
        mobileLayout,
      };

      return res.status(HttpStatusCode.Success).json(visibleProfile);
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceProfileParams.parse(req.params);
      const body = validateSpaceProfileUpdate.parse(req.body);

      const { space, permissions } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: [],
      });

      const [existing, memberFields] = await Promise.all([
        loadSpaceProfile(space.id, user.id),
        loadMemberProfileFields(space.id, user.id),
      ]);

      if (!memberFields)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      await assertFontIdsUsable(
        user.id,
        collectFontIds(body),
        collectFontIds(existing),
      );

      const nextMemberFields: MemberProfileFields = {
        nickname:
          body.nickname === undefined ? memberFields.nickname : body.nickname,
        avatar: body.avatar === undefined ? memberFields.avatar : body.avatar,
        banner: body.banner === undefined ? memberFields.banner : body.banner,
        bio: body.bio === undefined ? memberFields.bio : body.bio,
        pronouns:
          body.pronouns === undefined ? memberFields.pronouns : body.pronouns,
      };

      const canChangeNickname =
        permissions.has("Administrator") ||
        permissions.has("ManageNicknames") ||
        permissions.has("ChangeNickname");

      if (
        nextMemberFields.nickname !== memberFields.nickname &&
        !canChangeNickname
      ) {
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Missing Change Nickname permission",
        );
      }

      if (nextMemberFields.nickname !== memberFields.nickname)
        await enforceAutoMod({
          spaceId: space.id,
          author: user,
          source: "nickname",
          content: nextMemberFields.nickname,
        });
      if (nextMemberFields.bio !== memberFields.bio)
        await enforceAutoMod({
          spaceId: space.id,
          author: user,
          source: "bio",
          content: nextMemberFields.bio,
        });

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

      const sentBlocks =
        body.blocks === undefined || body.blocks === null
          ? body.blocks
          : normalizeSpaceBlocks(body.blocks as APIProfileBlock[]);
      const blocks =
        sentBlocks === undefined
          ? (existing?.blocks ?? null)
          : sentBlocks;

      const requestedMobileLayout =
        body.mobileLayout === undefined
          ? (existing?.mobileLayout ?? null)
          : body.mobileLayout;
      const mobileLayout = blocks
        ? normalizeMobileLayout(blocks, requestedMobileLayout ?? [])
        : null;

      const backgroundImageFit =
        body.backgroundImageFit === undefined
          ? (existing?.backgroundImageFit ?? null)
          : body.backgroundImageFit;

      const payload = {
        backgroundColor: body.backgroundColor ?? null,
        backgroundImage: body.backgroundImage ?? null,
        backgroundImageFit: body.backgroundImage ? backgroundImageFit : null,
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
            : await resolveTypingEmojis(user.id, body.typingEmojis, space.id),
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
        blocks,
        mobileLayout,
        updatedAt: new Date(),
      };

      const updated = await db.transaction(async (transaction) => {
        const [profileRow] = await transaction
          .insert(spaceMemberProfilesTable)
          .values({
            spaceId: BigInt(space.id),
            userId: BigInt(user.id),
            ...payload,
          })
          .onConflictDoUpdate({
            target: [
              spaceMemberProfilesTable.spaceId,
              spaceMemberProfilesTable.userId,
            ],
            set: payload,
          })
          .returning();

        await transaction
          .update(spaceMembersTable)
          .set({
            ...nextMemberFields,
            displayNameStyle: payload.displayNameStyle,
            typingEmojis: payload.typingEmojis,
            typingEmojiAnimation: payload.typingEmojiAnimation,
            typingText: payload.typingText,
          })
          .where(spaceMemberFilter(space.id, user.id));

        return profileRow ?? null;
      });

      if (!updated) {
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update space profile",
        );
      }

      const previousState = toSpaceProfileSnapshot(existing, memberFields);
      const prunedSnapshots =
        existing &&
        !isDeepStrictEqual(
          previousState,
          toSpaceProfileSnapshot(updated, nextMemberFields),
        )
          ? await recordSpaceProfileVersion(
              space.id,
              user.id,
              previousState,
              new Date(existing.updatedAt),
            )
          : [];

      await deleteCache("spaceMember", `${space.id}:${user.id}`);
      await invalidateCache("spaceMembers", space.id);
      await invalidateCache("spaceHydrated", space.id);

      const member = await getMember(space.id, user.id);
      const apiProfile = await hydrateSpaceProfileMusicPreviews(
        toAPISpaceProfile(updated),
      );

      const result: APISpaceMemberProfileSaveResult = {
        profile: apiProfile,
        member,
      };

      res.status(HttpStatusCode.Success).json(result);

      const profileEvent: APISpaceMemberProfileUpdateEvent = {
        spaceId: String(space.id),
        userId: String(user.id),
        updatedAt: apiProfile.updatedAt,
      };

      fireAndForgetAll([
        {
          label: "event:SpaceMemberProfileUpdate",
          run: () =>
            emitEvent({
              event: "SpaceMemberProfileUpdate",
              space_id: space.id,
              data: profileEvent,
            }),
          meta: { userId: user.id, spaceId: space.id },
        },
        ...(member
          ? [
              {
                label: "event:SpaceMemberUpdate",
                run: () =>
                  emitEvent({
                    event: "SpaceMemberUpdate",
                    space_id: space.id,
                    data: member,
                  }),
                meta: { userId: user.id, spaceId: space.id },
              },
            ]
          : []),
      ]);

      fireAndForget(
        async () => {
          await cleanupOrphanedProfileAssets(
            user.id,
            [
              toSpaceProfileAssetSource(previousState),
              ...prunedSnapshots.map(toSpaceProfileAssetSource),
            ],
            await loadUserAssetKeepSources(user.id),
          );
        },
        {
          label: "spaceProfile:cleanupOrphanedAssets",
          meta: { userId: user.id, spaceId: space.id },
        },
      );
    } catch (err) {
      next(err);
    }
  }

  static async getVersions(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceProfileParams.parse(req.params);

      const { space } = await requireSpacePermissions({
        spaceId,
        userId: user.id,
        needed: [],
      });

      const rows = await db
        .select()
        .from(spaceMemberProfileVersionsTable)
        .where(spaceVersionFilter(space.id, user.id))
        .orderBy(
          desc(spaceMemberProfileVersionsTable.savedAt),
          desc(spaceMemberProfileVersionsTable.id),
        )
        .limit(PROFILE_VERSION_LIMIT);

      const versions: APISpaceMemberProfileVersion[] = rows.map((row) => ({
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
      const { spaceId, versionId } = validateSpaceProfileVersionDelete.parse(
        req.params,
      );

      const removedVersions = await db
        .delete(spaceMemberProfileVersionsTable)
        .where(
          and(
            eq(spaceMemberProfileVersionsTable.id, Number(versionId)),
            spaceVersionFilter(spaceId, user.id),
          ),
        )
        .returning({ snapshot: spaceMemberProfileVersionsTable.snapshot });

      if (removedVersions.length === 0) {
        throw new HttpException(HttpStatusCode.NotFound, "Version not found");
      }

      res.status(HttpStatusCode.NoContent).send();

      fireAndForget(
        async () => {
          await cleanupOrphanedProfileAssets(
            user.id,
            removedVersions.map((version) =>
              toSpaceProfileAssetSource(version.snapshot),
            ),
            await loadUserAssetKeepSources(user.id),
          );
        },
        {
          label: "spaceProfile:cleanupDeletedVersionAssets",
          meta: { userId: user.id, spaceId },
        },
      );
    } catch (err) {
      next(err);
    }
  }
}
