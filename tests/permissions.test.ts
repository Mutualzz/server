import {
  hasAll,
  permissionFlags,
  resolveBaseBits,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const SPACE_ID = "100";
const MODERATOR_ROLE_ID = "200";
const MUTED_ROLE_ID = "201";
const USER_ID = "300";
const OTHER_USER_ID = "301";

const { KickMembers, SendMessages, ViewChannel } = permissionFlags;

const channelBits = (
  options: Partial<Parameters<typeof resolveEffectiveChannelBits>[0]>,
) =>
  resolveEffectiveChannelBits({
    baseBits: ViewChannel,
    userId: USER_ID,
    everyoneRoleId: SPACE_ID,
    memberRoleIds: [],
    ...options,
  });

const overwrite = (
  target: { roleId: string } | { userId: string },
  allow: bigint,
  deny: bigint,
) => ({ roleId: null, userId: null, allow, deny, ...target });

describe("space permissions", () => {
  const roles = [
    { id: SPACE_ID, allow: ViewChannel | SendMessages, deny: 0n },
    { id: MODERATOR_ROLE_ID, allow: KickMembers, deny: 0n },
    { id: MUTED_ROLE_ID, allow: 0n, deny: SendMessages },
  ];

  test("a member without roles only gets @everyone", () => {
    assert.equal(
      resolveBaseBits(SPACE_ID, roles, []),
      ViewChannel | SendMessages,
    );
  });

  test("roles add permissions", () => {
    const bits = resolveBaseBits(SPACE_ID, roles, [MODERATOR_ROLE_ID]);
    assert.ok(hasAll(bits, KickMembers | SendMessages));
  });

  test("a denying role wins over an allowing one in any order", () => {
    const expected = ViewChannel | KickMembers;
    assert.equal(
      resolveBaseBits(SPACE_ID, roles, [MODERATOR_ROLE_ID, MUTED_ROLE_ID]),
      expected,
    );
    assert.equal(
      resolveBaseBits(SPACE_ID, roles, [MUTED_ROLE_ID, MODERATOR_ROLE_ID]),
      expected,
    );
  });

  test("an unknown role gives nothing", () => {
    assert.equal(
      resolveBaseBits(SPACE_ID, roles, ["999"]),
      ViewChannel | SendMessages,
    );
  });
});

describe("channel permissions", () => {
  const hiddenFromEveryone = overwrite({ roleId: SPACE_ID }, 0n, ViewChannel);

  test("a channel hidden from @everyone is hidden", () => {
    assert.equal(channelBits({ channelOverwrites: [hiddenFromEveryone] }), 0n);
  });

  test("a role can be let into a hidden channel", () => {
    const channelOverwrites = [
      overwrite({ roleId: MODERATOR_ROLE_ID }, ViewChannel, 0n),
      hiddenFromEveryone,
    ];
    assert.equal(
      channelBits({ channelOverwrites, memberRoleIds: [MODERATOR_ROLE_ID] }),
      ViewChannel,
    );
    assert.equal(channelBits({ channelOverwrites }), 0n);
  });

  test("between two roles, allow wins over deny", () => {
    const channelOverwrites = [
      overwrite({ roleId: MODERATOR_ROLE_ID }, ViewChannel, 0n),
      overwrite({ roleId: MUTED_ROLE_ID }, 0n, ViewChannel),
    ];
    assert.equal(
      channelBits({
        channelOverwrites,
        memberRoleIds: [MODERATOR_ROLE_ID, MUTED_ROLE_ID],
      }),
      ViewChannel,
    );
  });

  test("a member overwrite wins over roles", () => {
    const channelOverwrites = [
      overwrite({ userId: USER_ID }, 0n, ViewChannel),
      overwrite({ roleId: MODERATOR_ROLE_ID }, ViewChannel, 0n),
    ];
    assert.equal(
      channelBits({ channelOverwrites, memberRoleIds: [MODERATOR_ROLE_ID] }),
      0n,
    );
  });

  test("another member's overwrite changes nothing", () => {
    const channelOverwrites = [
      hiddenFromEveryone,
      overwrite({ userId: OTHER_USER_ID }, ViewChannel, 0n),
    ];
    assert.equal(channelBits({ channelOverwrites }), 0n);
  });

  test("a hidden category hides its channels", () => {
    assert.equal(channelBits({ parentOverwrites: [hiddenFromEveryone] }), 0n);
  });

  test("a channel overwrite wins over its category", () => {
    assert.equal(
      channelBits({
        parentOverwrites: [hiddenFromEveryone],
        channelOverwrites: [overwrite({ roleId: SPACE_ID }, ViewChannel, 0n)],
      }),
      ViewChannel,
    );
  });
});
