import {
  permissionFlags,
  resolveBaseBits,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import { PermissionFlagsBits } from "discord.js";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type DiscordGuildChannel,
  type ImportedOverwrite,
  importedOverwrites,
  overwritesIgnoringCategory,
  overwritesMatch,
} from "../src/util/discordApi.ts";

const roleIds = new Map([
  ["everyone", 1n],
  ["mods", 2n],
]);
const view = PermissionFlagsBits.ViewChannel.toString();

const discordChannel = (
  ...overwrites: [id: string, allow: string, deny: string, type?: number][]
): DiscordGuildChannel => ({
  id: "1",
  name: "general",
  type: 0,
  position: 0,
  permission_overwrites: overwrites.map(([id, allow, deny, type = 0]) => ({
    id,
    type,
    allow,
    deny,
  })),
});

const isSynced = (
  channel: DiscordGuildChannel,
  category: DiscordGuildChannel,
) =>
  overwritesMatch(
    importedOverwrites(channel, roleIds),
    importedOverwrites(category, roleIds),
  );

describe("Discord import of synced channels", () => {
  const category = discordChannel(["everyone", "0", view], ["mods", view, "0"]);

  test("maps role overwrites and skips members and unknown roles", () => {
    assert.deepEqual(
      importedOverwrites(
        discordChannel(
          ["everyone", "0", view],
          ["not-imported", view, "0"],
          ["someone", view, "0", 1],
          ["mods", "0", "0"],
        ),
        roleIds,
      ),
      [{ roleId: 1n, allow: 0n, deny: permissionFlags.ViewChannel }],
    );
  });

  test("same permissions in any order are synced", () => {
    assert.equal(
      isSynced(
        discordChannel(["mods", view, "0"], ["everyone", "0", view]),
        category,
      ),
      true,
    );
  });

  test("different, missing or extra permissions are not synced", () => {
    assert.equal(
      isSynced(discordChannel(["everyone", "0", view]), category),
      false,
    );
    assert.equal(
      isSynced(
        discordChannel(["everyone", "0", view], ["mods", "0", view]),
        category,
      ),
      false,
    );
    assert.equal(isSynced(category, discordChannel()), false);
  });
});

const EVERYONE = 1n;
const ROLE_IDS = [EVERYONE, 2n, 3n];
const STATES = [
  { allow: 0n, deny: 0n },
  { allow: 1n, deny: 0n },
  { allow: 0n, deny: 1n },
];

const allStates = (count: number): number[][] =>
  count === 0
    ? [[]]
    : allStates(count - 1).flatMap((states) =>
        STATES.map((_, index) => [...states, index]),
      );

const toRows = (states: number[]): ImportedOverwrite[] =>
  states.map((state, index) => ({ roleId: ROLE_IDS[index], ...STATES[state] }));

const resolveBits = (
  roles: ImportedOverwrite[],
  memberRoleIds: string[],
  channel: ImportedOverwrite[],
  category: ImportedOverwrite[] | null,
) => {
  const toLayer = (overwrites: ImportedOverwrite[]) =>
    overwrites.map(({ roleId, allow, deny }) => ({
      roleId: roleId.toString(),
      allow,
      deny,
    }));
  return resolveEffectiveChannelBits({
    baseBits: resolveBaseBits(
      EVERYONE.toString(),
      roles.map(({ roleId, allow, deny }) => ({
        id: roleId.toString(),
        allow,
        deny,
      })),
      memberRoleIds,
    ),
    userId: "9",
    everyoneRoleId: EVERYONE.toString(),
    memberRoleIds,
    parentOverwrites: category && toLayer(category),
    channelOverwrites: toLayer(channel),
  });
};

describe("Discord import of channels that aren't synced", () => {
  test("a public channel in a private category stays public", () => {
    const deny = permissionFlags.ViewChannel;
    assert.deepEqual(
      overwritesIgnoringCategory(
        [],
        [{ roleId: EVERYONE, allow: 0n, deny }],
        [{ roleId: EVERYONE, allow: deny, deny: 0n }],
        EVERYONE,
      ),
      [{ roleId: EVERYONE, allow: deny, deny: 0n }],
    );
  });

  test("every combination matches Discord or is stricter, never looser", () => {
    const combinations = allStates(ROLE_IDS.length).map(toRows);
    let stricter = 0;

    for (const roles of combinations)
      for (const category of combinations)
        for (const channel of combinations) {
          const detached = overwritesIgnoringCategory(
            channel,
            category,
            roles,
            EVERYONE,
          );
          const hasRoleDeny = [...roles, ...channel].some(
            ({ deny }) => deny !== 0n,
          );
          for (const memberRoleIds of [[], ["2"], ["3"], ["2", "3"]]) {
            const discord = resolveBits(roles, memberRoleIds, channel, null);
            const imported = resolveBits(
              roles,
              memberRoleIds,
              detached,
              category,
            );
            if (discord === imported) continue;
            assert.equal(imported & ~discord, 0n);
            assert.equal(hasRoleDeny, true);
            stricter++;
          }
        }

    assert.ok(stricter > 0);
  });
});
