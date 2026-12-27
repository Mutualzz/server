import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { minecraftPermissions, permissionFlags } from "@mutualzz/bitfield";
import { ChannelType } from "@mutualzz/types";
import { PermissionFlagsBits } from "discord.js";
import {
  type DiscordGuildChannel,
  discordForumRequiresTag,
  discordForumSortsByCreation,
  discordForumUsesGallery,
  importedForumEmoji,
  importedForumTags,
  mapDiscordChannelType,
  mapDiscordPermissions,
} from "../src/util/discordApi.ts";

const discordForum = (
  overrides: Partial<DiscordGuildChannel> = {},
): DiscordGuildChannel => ({
  id: "1",
  name: "help",
  type: 15,
  position: 0,
  ...overrides,
});

const discordTag = (
  name: string,
  emoji: Partial<{ emoji_id: string; emoji_name: string }> = {},
) => ({
  id: name,
  name,
  moderated: false,
  emoji_id: emoji.emoji_id ?? null,
  emoji_name: emoji.emoji_name ?? null,
});

describe("Discord import of forums", () => {
  test("maps forum, media, announcement and stage channels", () => {
    assert.equal(mapDiscordChannelType(15), ChannelType.Forum);
    assert.equal(mapDiscordChannelType(16), ChannelType.Forum);
    assert.equal(mapDiscordChannelType(5), ChannelType.Text);
    assert.equal(mapDiscordChannelType(13), ChannelType.Voice);
    assert.equal(mapDiscordChannelType(11), null);
    assert.equal(mapDiscordChannelType(14), null);
  });

  test("copies thread permissions", () => {
    const createPublicThreads = 1n << 35n;
    const sendMessagesInThreads = 1n << 38n;
    const mapped = mapDiscordPermissions(
      (createPublicThreads | sendMessagesInThreads).toString(),
    );
    assert.equal(mapped, (1n << 31n) | (1n << 33n));
  });

  test("every Mutualzz permission except the Minecraft ones comes from a Discord permission", () => {
    const everyDiscordPermission = Object.values(PermissionFlagsBits).reduce(
      (all, bit) => all | bit,
      0n,
    );
    const mapped = mapDiscordPermissions(everyDiscordPermission.toString());
    const missing = Object.entries(permissionFlags)
      .filter(([, bit]) => (mapped & bit) !== bit)
      .map(([name]) => name);
    assert.deepEqual(missing, [...minecraftPermissions]);
  });

  test("reads the require tag flag, layout and sort order", () => {
    assert.equal(discordForumRequiresTag(discordForum({ flags: 16 })), true);
    assert.equal(discordForumRequiresTag(discordForum({ flags: 2 })), false);
    assert.equal(
      discordForumUsesGallery(discordForum({ default_forum_layout: 2 })),
      true,
    );
    assert.equal(
      discordForumUsesGallery(discordForum({ default_forum_layout: 1 })),
      false,
    );
    assert.equal(discordForumUsesGallery(discordForum({ type: 16 })), true);
    assert.equal(
      discordForumSortsByCreation(discordForum({ default_sort_order: 1 })),
      true,
    );
    assert.equal(
      discordForumSortsByCreation(discordForum({ default_sort_order: null })),
      false,
    );
  });

  test("keeps custom emojis only when they were imported", () => {
    const imported = new Map([["10", 99n]]);
    assert.deepEqual(
      importedForumEmoji({ emoji_id: "10", emoji_name: "pog" }, imported),
      { emojiId: 99n, emojiName: null },
    );
    assert.deepEqual(
      importedForumEmoji({ emoji_id: "11", emoji_name: "gone" }, imported),
      { emojiId: null, emojiName: null },
    );
    assert.deepEqual(
      importedForumEmoji({ emoji_id: null, emoji_name: "🔥" }, imported),
      { emojiId: null, emojiName: "🔥" },
    );
    assert.deepEqual(importedForumEmoji(null, imported), {
      emojiId: null,
      emojiName: null,
    });
  });

  test("cleans tag names, drops duplicates and stops at 20 tags", () => {
    const tags = importedForumTags(
      discordForum({
        available_tags: [
          discordTag("  Bug  ", { emoji_name: "🐛" }),
          discordTag("bug"),
          discordTag("   "),
          discordTag("A name that is far too long for a tag"),
          ...Array.from({ length: 25 }, (_, index) =>
            discordTag(`tag ${index}`),
          ),
        ],
      }),
      new Map(),
    );
    assert.equal(tags.length, 20);
    assert.deepEqual(tags[0], {
      name: "Bug",
      emojiId: null,
      emojiName: "🐛",
      moderated: false,
    });
    assert.equal(tags[1].name, "A name that is far t");
    assert.equal(tags[2].name, "tag 0");
  });
});
