import { permissionFlags } from "@mutualzz/bitfield";
import { ChannelType } from "@mutualzz/types";
import {
  FORUM_TAG_NAME_MAX_LENGTH,
  sanitizeMarkdownDisplayText,
} from "@mutualzz/validators";
import {
  ChannelFlags as DiscordChannelFlags,
  ChannelType as DiscordChannelType,
  DiscordAPIError,
  ForumLayoutType as DiscordForumLayout,
  SortOrderType as DiscordSortOrder,
  OverwriteType,
  PermissionFlagsBits,
  REST,
  Routes,
} from "discord.js";

const DISCORD_API = "https://discord.com/api/v10";

let discordBotRest: REST | null = null;

function botRest() {
  if (discordBotRest) return discordBotRest;
  const token = process.env.BOT_TOKEN;
  if (!token) throw new Error("BOT_TOKEN is not defined");
  discordBotRest = new REST({ version: "10" }).setToken(token);
  return discordBotRest;
}

export interface DiscordOAuthTokens {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
  guild?: DiscordGuild;
}

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  banner?: string | null;
  accent_color?: number | null;
  email?: string | null;
  verified?: boolean;
}

export interface DiscordUserProfile {
  bio?: string | null;
}

export interface DiscordGuildChannel {
  id: string;
  name: string;
  type: number;
  position: number;
  parent_id?: string | null;
  topic?: string | null;
  nsfw?: boolean;
  permission_overwrites?: DiscordPermissionOverwrite[];
  rate_limit_per_user?: number;
  flags?: number;
  available_tags?: DiscordForumTag[];
  default_reaction_emoji?: DiscordForumEmoji | null;
  default_sort_order?: number | null;
  default_forum_layout?: number;
  default_thread_rate_limit_per_user?: number;
}

export interface DiscordForumEmoji {
  emoji_id: string | null;
  emoji_name: string | null;
}

export interface DiscordForumTag extends DiscordForumEmoji {
  id: string;
  name: string;
  moderated: boolean;
}

export interface DiscordPermissionOverwrite {
  id: string;
  type: OverwriteType;
  allow: string;
  deny: string;
}

export interface DiscordGuildRole {
  id: string;
  name: string;
  color: number;
  hoist: boolean;
  position: number;
  permissions: string;
  managed: boolean;
  mentionable: boolean;
}

export interface DiscordGuild {
  id: string;
  name: string;
  icon?: string | null;
  description?: string | null;
}

export interface DiscordGuildEmoji {
  id: string;
  name: string;
  animated?: boolean;
}

export const DiscordStickerFormat = {
  Png: 1,
  Apng: 2,
  Lottie: 3,
  Gif: 4,
} as const;

export interface DiscordGuildSticker {
  id: string;
  name: string;
  format_type: number;
  available?: boolean;
}

export type DiscordAuthPurpose = "auth" | "import";

const DISCORD_ADMINISTRATOR_PERMISSION = PermissionFlagsBits.Administrator;

export function discordAuthorizeUrl(
  state: string,
  redirectUri: string,
  purpose: DiscordAuthPurpose = "auth",
) {
  const clientId = process.env.DISCORD_CLIENT_ID;
  if (!clientId) throw new Error("DISCORD_CLIENT_ID is not defined");

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });

  if (purpose === "import") {
    params.set("scope", "bot identify");
    params.set("permissions", DISCORD_ADMINISTRATOR_PERMISSION.toString());
  } else {
    params.set("scope", "identify email guilds");
    params.set("prompt", "consent");
  }

  return `https://discord.com/api/oauth2/authorize?${params}`;
}

export async function exchangeDiscordCode(
  code: string,
  redirectUri: string,
): Promise<DiscordOAuthTokens> {
  const clientId = process.env.DISCORD_CLIENT_ID;
  const clientSecret = process.env.DISCORD_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Discord OAuth is not configured");
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });

  const res = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const failureDetails = await res.text().catch(() => "");
    throw new Error(
      `Discord token exchange failed (${res.status}): ${failureDetails}`,
    );
  }

  return res.json() as Promise<DiscordOAuthTokens>;
}

export async function fetchDiscordUser(
  accessToken: string,
): Promise<DiscordUser> {
  const res = await fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) throw new Error(`Discord user fetch failed (${res.status})`);
  return res.json() as Promise<DiscordUser>;
}

export async function fetchDiscordUserProfile(
  accessToken: string,
): Promise<DiscordUserProfile> {
  const res = await fetch(`${DISCORD_API}/users/@me/profile`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) return { bio: null };
  return res.json() as Promise<DiscordUserProfile>;
}

export function discordAvatarUrl(user: DiscordUser) {
  if (!user.avatar) return null;
  const ext = user.avatar.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=256`;
}

export function discordBannerUrl(user: DiscordUser) {
  if (!user.banner) return null;
  const ext = user.banner.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/banners/${user.id}/${user.banner}.${ext}?size=512`;
}

export function fetchDiscordGuild(guildId: string) {
  return botRest().get(Routes.guild(guildId)) as Promise<DiscordGuild>;
}

export function fetchDiscordGuildChannels(guildId: string) {
  return botRest().get(Routes.guildChannels(guildId)) as Promise<
    DiscordGuildChannel[]
  >;
}

export function fetchDiscordGuildRoles(guildId: string) {
  return botRest().get(Routes.guildRoles(guildId)) as Promise<
    DiscordGuildRole[]
  >;
}

export function fetchDiscordGuildEmojis(guildId: string) {
  return botRest().get(Routes.guildEmojis(guildId)) as Promise<
    DiscordGuildEmoji[]
  >;
}

export function fetchDiscordGuildStickers(guildId: string) {
  return botRest().get(Routes.guildStickers(guildId)) as Promise<
    DiscordGuildSticker[]
  >;
}

export async function fetchDiscordBotJoinedAt(guildId: string) {
  const botUser = (await botRest().get(Routes.user())) as { id: string };

  try {
    const botMember = (await botRest().get(
      Routes.guildMember(guildId, botUser.id),
    )) as { joined_at: string };
    return new Date(botMember.joined_at).getTime();
  } catch (error) {
    if (error instanceof DiscordAPIError) return null;
    throw error;
  }
}

export async function leaveDiscordGuild(guildId: string) {
  try {
    await botRest().delete(Routes.userGuild(guildId));
  } catch (error) {
    if (error instanceof DiscordAPIError && error.status === 404) return;
    throw error;
  }
}

export function isImportableDiscordSticker(sticker: DiscordGuildSticker) {
  return sticker.format_type !== DiscordStickerFormat.Lottie;
}

export function discordStickerUrl(sticker: DiscordGuildSticker) {
  if (sticker.format_type === DiscordStickerFormat.Gif)
    return `https://media.discordapp.net/stickers/${sticker.id}.gif`;
  return `https://cdn.discordapp.com/stickers/${sticker.id}.png`;
}

export function isDiscordChannelPrivate(
  channel: DiscordGuildChannel,
  guildId: string,
) {
  const everyoneOverwrite = channel.permission_overwrites?.find(
    (overwrite) =>
      overwrite.type === OverwriteType.Role && overwrite.id === guildId,
  );
  if (!everyoneOverwrite) return false;
  return (
    (BigInt(everyoneOverwrite.deny) & PermissionFlagsBits.ViewChannel) ===
    PermissionFlagsBits.ViewChannel
  );
}

export interface ImportedOverwrite {
  roleId: bigint;
  allow: bigint;
  deny: bigint;
}

export function importedOverwrites(
  channel: DiscordGuildChannel,
  roleIds: ReadonlyMap<string, bigint>,
): ImportedOverwrite[] {
  return (channel.permission_overwrites ?? []).flatMap((overwrite) => {
    const roleId = roleIds.get(overwrite.id);
    if (overwrite.type !== OverwriteType.Role || roleId === undefined)
      return [];

    const allow = mapDiscordPermissions(overwrite.allow);
    const deny = mapDiscordPermissions(overwrite.deny);
    return allow === 0n && deny === 0n ? [] : [{ roleId, allow, deny }];
  });
}

export function overwritesMatch(
  channelOverwrites: ImportedOverwrite[],
  categoryOverwrites: ImportedOverwrite[],
) {
  if (channelOverwrites.length !== categoryOverwrites.length) return false;
  const categoryByRole = new Map(
    categoryOverwrites.map((overwrite) => [overwrite.roleId, overwrite]),
  );
  return channelOverwrites.every(({ roleId, allow, deny }) => {
    const inherited = categoryByRole.get(roleId);
    return inherited?.allow === allow && inherited.deny === deny;
  });
}

export function overwritesIgnoringCategory(
  channelOverwrites: ImportedOverwrite[],
  categoryOverwrites: ImportedOverwrite[],
  roles: ImportedOverwrite[],
  everyoneRoleId: bigint,
): ImportedOverwrite[] {
  const detached = new Map(
    channelOverwrites.map((overwrite) => [overwrite.roleId, { ...overwrite }]),
  );
  const channelBits = (roleId: bigint) => {
    const overwrite = detached.get(roleId);
    return overwrite ? overwrite.allow | overwrite.deny : 0n;
  };
  const everyoneBits = channelBits(everyoneRoleId);
  const inheritedBits = categoryOverwrites.reduce(
    (bits, { roleId, allow, deny }) =>
      bits | ((allow | deny) & ~channelBits(roleId)),
    0n,
  );
  const resetBits = inheritedBits & ~everyoneBits;
  if (resetBits === 0n) return channelOverwrites;

  const everyone = roles.find((role) => role.roleId === everyoneRoleId);
  const everyoneBase = (everyone?.allow ?? 0n) & ~(everyone?.deny ?? 0n);
  const otherRoles = roles.filter((role) => role.roleId !== everyoneRoleId);
  const deniedBits = [...channelOverwrites, ...roles].reduce(
    (bits, { deny }) => bits | deny,
    0n,
  );

  const addBits = (roleId: bigint, allow: bigint, deny: bigint) => {
    if (allow === 0n && deny === 0n) return;
    const current = detached.get(roleId) ?? { roleId, allow: 0n, deny: 0n };
    detached.set(roleId, {
      roleId,
      allow: current.allow | allow,
      deny: current.deny | deny,
    });
  };

  for (const { roleId, allow, deny } of otherRoles) {
    const openBits = resetBits & ~channelBits(roleId);
    addBits(
      roleId,
      openBits & allow & ~everyoneBase & ~deniedBits,
      openBits & deny & everyoneBase,
    );
  }
  addBits(everyoneRoleId, resetBits & everyoneBase, resetBits & ~everyoneBase);

  return [...detached.values()];
}

export function discordGuildIconUrl(guild: DiscordGuild, size = 128) {
  if (!guild.icon) return null;
  const extension = guild.icon.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.${extension}?size=${size}`;
}

export function mapDiscordChannelType(type: number): ChannelType | null {
  if (
    type === DiscordChannelType.GuildText ||
    type === DiscordChannelType.GuildAnnouncement
  )
    return ChannelType.Text;
  if (
    type === DiscordChannelType.GuildVoice ||
    type === DiscordChannelType.GuildStageVoice
  )
    return ChannelType.Voice;
  if (type === DiscordChannelType.GuildCategory) return ChannelType.Category;
  if (
    type === DiscordChannelType.GuildForum ||
    type === DiscordChannelType.GuildMedia
  )
    return ChannelType.Forum;
  return null;
}

const MAX_IMPORTED_FORUM_TAGS = 20;
const MAX_FORUM_EMOJI_NAME_LENGTH = 64;

export const importedForumEmoji = (
  emoji: DiscordForumEmoji | null | undefined,
  emojiIdMap: Map<string, bigint>,
) => {
  if (!emoji) return { emojiId: null, emojiName: null };
  if (emoji.emoji_id)
    return {
      emojiId: emojiIdMap.get(emoji.emoji_id) ?? null,
      emojiName: null,
    };
  const emojiName = emoji.emoji_name?.trim();
  return {
    emojiId: null,
    emojiName:
      emojiName && emojiName.length <= MAX_FORUM_EMOJI_NAME_LENGTH
        ? emojiName
        : null,
  };
};

export const importedForumTags = (
  channel: DiscordGuildChannel,
  emojiIdMap: Map<string, bigint>,
) => {
  const takenNames = new Set<string>();
  const tags: {
    name: string;
    emojiId: bigint | null;
    emojiName: string | null;
    moderated: boolean;
  }[] = [];
  for (const tag of channel.available_tags ?? []) {
    if (tags.length >= MAX_IMPORTED_FORUM_TAGS) break;
    const name = sanitizeMarkdownDisplayText(tag.name.trim())
      .trim()
      .slice(0, FORUM_TAG_NAME_MAX_LENGTH)
      .trim();
    if (!name || takenNames.has(name.toLowerCase())) continue;
    takenNames.add(name.toLowerCase());
    tags.push({
      name,
      ...importedForumEmoji(tag, emojiIdMap),
      moderated: tag.moderated,
    });
  }
  return tags;
};

export const isDiscordMediaChannel = (channel: DiscordGuildChannel) =>
  channel.type === DiscordChannelType.GuildMedia;

export const discordForumRequiresTag = (channel: DiscordGuildChannel) =>
  ((channel.flags ?? 0) & DiscordChannelFlags.RequireTag) !== 0;

export const discordForumUsesGallery = (channel: DiscordGuildChannel) =>
  isDiscordMediaChannel(channel) ||
  channel.default_forum_layout === DiscordForumLayout.GalleryView;

export const discordForumSortsByCreation = (channel: DiscordGuildChannel) =>
  channel.default_sort_order === DiscordSortOrder.CreationDate;

function discordChannelSortGroup(type: number) {
  if (type === DiscordChannelType.GuildCategory) return 2;
  if (
    type === DiscordChannelType.GuildVoice ||
    type === DiscordChannelType.GuildStageVoice
  )
    return 1;
  return 0;
}

export function sortDiscordChannelsForDisplay(channels: DiscordGuildChannel[]) {
  return [...channels].sort(
    (first, second) =>
      discordChannelSortGroup(first.type) -
        discordChannelSortGroup(second.type) ||
      first.position - second.position ||
      Number(BigInt(first.id) - BigInt(second.id)),
  );
}

const SAME_NAME_PERMISSIONS = [
  "Administrator",
  "ManageChannels",
  "ManageRoles",
  "ManageWebhooks",
  "ViewAuditLog",
  "KickMembers",
  "BanMembers",
  "ModerateMembers",
  "MuteMembers",
  "DeafenMembers",
  "MoveMembers",
  "ManageNicknames",
  "ViewChannel",
  "SendMessages",
  "ReadMessageHistory",
  "ManageMessages",
  "PinMessages",
  "EmbedLinks",
  "AttachFiles",
  "SendTTSMessages",
  "SendVoiceMessages",
  "SendPolls",
  "BypassSlowmode",
  "MentionEveryone",
  "AddReactions",
  "ManageThreads",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
  "UseExternalEmojis",
  "UseExternalStickers",
  "UseExternalSounds",
  "UseExternalApps",
  "Connect",
  "Speak",
  "Stream",
  "UseVAD",
  "PrioritySpeaker",
  "RequestToSpeak",
  "UseSoundboard",
  "UseEmbeddedActivities",
  "ChangeNickname",
  "UseApplicationCommands",
  "ManageEvents",
  "CreateEvents",
] as const satisfies readonly (keyof typeof PermissionFlagsBits &
  keyof typeof permissionFlags)[];

const DISCORD_TO_MUTUALZZ_PERMISSIONS: [bigint, bigint][] = [
  ...SAME_NAME_PERMISSIONS.map((name): [bigint, bigint] => [
    PermissionFlagsBits[name],
    permissionFlags[name],
  ]),
  [PermissionFlagsBits.ManageGuild, permissionFlags.ManageSpace],
  [PermissionFlagsBits.ViewGuildInsights, permissionFlags.ViewSpaceInsights],
  [
    PermissionFlagsBits.ManageGuildExpressions,
    permissionFlags.ManageExpressions,
  ],
  [
    PermissionFlagsBits.CreateGuildExpressions,
    permissionFlags.CreateExpressions,
  ],
  [PermissionFlagsBits.CreateInstantInvite, permissionFlags.CreateInvites],
];

export function mapDiscordPermissions(raw: string) {
  const discordPermissions = BigInt(raw);
  let mutualzzPermissions = 0n;

  for (const [discordBit, mutualzzBit] of DISCORD_TO_MUTUALZZ_PERMISSIONS) {
    if ((discordPermissions & discordBit) === discordBit)
      mutualzzPermissions |= mutualzzBit;
  }

  return mutualzzPermissions;
}

export function discordEmojiUrl(emoji: DiscordGuildEmoji) {
  const ext = emoji.animated ? "gif" : "png";
  return `https://cdn.discordapp.com/emojis/${emoji.id}.${ext}`;
}
