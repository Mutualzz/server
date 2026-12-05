import {
  db,
  fontsTable,
  spaceMemberProfilesTable,
  spaceMemberProfileVersionsTable,
  spaceMembersTable,
  themesTable,
  userProfilesTable,
  userProfileVersionsTable,
} from "@mutualzz/database";
import type {
  APISpaceMemberProfile,
  APISpaceMemberProfileSnapshot,
} from "@mutualzz/types";
import { eq } from "drizzle-orm";
import type { ProfileAssetSource } from "./profileAssets";

export const toSpaceProfileAssetSource = (
  source:
    | Pick<
        APISpaceMemberProfile,
        | "backgroundImage"
        | "pageFontFamily"
        | "displayNameStyle"
        | "profileMusic"
        | "blocks"
        | "mobileBlocks"
      >
    | APISpaceMemberProfileSnapshot,
): ProfileAssetSource => ({
  backgroundImage: source.backgroundImage,
  pageFontFamily: source.pageFontFamily,
  displayNameStyle: source.displayNameStyle,
  profileMusic: source.profileMusic,
  blocks: source.blocks ?? [],
  mobileBlocks: source.mobileBlocks ?? [],
  banner: "banner" in source ? source.banner : null,
  images: "avatar" in source && source.avatar ? [source.avatar] : [],
});

export const loadUserAssetKeepSources = async (
  userId: string,
): Promise<ProfileAssetSource[]> => {
  const userKey = BigInt(userId);

  const [
    profile,
    versions,
    memberships,
    spaceProfiles,
    spaceVersions,
    themes,
    fonts,
  ] = await Promise.all([
    db.query.userProfilesTable.findFirst({
      where: eq(userProfilesTable.userId, userKey),
    }),
    db
      .select({ snapshot: userProfileVersionsTable.snapshot })
      .from(userProfileVersionsTable)
      .where(eq(userProfileVersionsTable.userId, userKey)),
    db
      .select({
        avatar: spaceMembersTable.avatar,
        banner: spaceMembersTable.banner,
      })
      .from(spaceMembersTable)
      .where(eq(spaceMembersTable.userId, userKey)),
    db
      .select()
      .from(spaceMemberProfilesTable)
      .where(eq(spaceMemberProfilesTable.userId, userKey)),
    db
      .select({ snapshot: spaceMemberProfileVersionsTable.snapshot })
      .from(spaceMemberProfileVersionsTable)
      .where(eq(spaceMemberProfileVersionsTable.userId, userKey)),
    db
      .select({ typography: themesTable.typography })
      .from(themesTable)
      .where(eq(themesTable.authorId, userKey)),
    db
      .select({ hash: fontsTable.hash, ext: fontsTable.ext })
      .from(fontsTable)
      .where(eq(fontsTable.ownerId, userKey)),
  ]);

  const memberImages = memberships.flatMap((membership) =>
    [membership.avatar, membership.banner].filter(
      (hash): hash is string => !!hash,
    ),
  );

  return [
    ...(profile ? [profile] : []),
    ...versions.map((version) => version.snapshot),
    { images: memberImages },
    ...spaceProfiles.map(toSpaceProfileAssetSource),
    ...spaceVersions.map((version) =>
      toSpaceProfileAssetSource(version.snapshot),
    ),
    ...themes.map((theme) => ({
      pageFontFamily: theme.typography.fontFamily ?? null,
    })),
    ...fonts.map((font) => ({
      pageFontFamily: `font:${font.hash}.${font.ext}`,
    })),
  ];
};
