import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type APICommandPermission,
  type APICommandPermissions,
  CommandPermissionType,
} from "@mutualzz/types";
import { isCommandAllowed } from "../src/util/commandPermissions.ts";

const SPACE = "1";
const ROLE = "2";
const OTHER_ROLE = "3";
const USER = "4";
const CHANNEL = "5";
const COMMAND = "6";

const role = (targetId: string, allow: boolean): APICommandPermission => ({
  type: CommandPermissionType.Role,
  targetId,
  allow,
});
const member = (allow: boolean): APICommandPermission => ({
  type: CommandPermissionType.Member,
  targetId: USER,
  allow,
});
const channel = (targetId: string, allow: boolean): APICommandPermission => ({
  type: CommandPermissionType.Channel,
  targetId,
  allow,
});

const isAllowed = (
  command: APICommandPermission[],
  bot: APICommandPermission[] = [],
  hasDefaultPermissions = true,
) => {
  const rules: APICommandPermissions[] = [
    { commandId: COMMAND, permissions: command },
    { commandId: null, permissions: bot },
  ];
  return isCommandAllowed({
    rules,
    commandId: COMMAND,
    spaceId: SPACE,
    channelId: CHANNEL,
    userId: USER,
    roleIds: [SPACE, ROLE, OTHER_ROLE],
    hasDefaultPermissions,
  });
};

describe("command permissions", () => {
  test("without rules the default permissions decide", () => {
    assert.equal(isAllowed([]), true);
    assert.equal(isAllowed([], [], false), false);
  });

  test("a member rule beats roles, and roles beat everyone", () => {
    assert.equal(isAllowed([role(SPACE, false)]), false);
    assert.equal(isAllowed([role(SPACE, false), role(ROLE, true)]), true);
    assert.equal(isAllowed([role(ROLE, false), role(OTHER_ROLE, true)]), true);
    assert.equal(isAllowed([role(ROLE, true), member(false)]), false);
    assert.equal(isAllowed([role(ROLE, false), member(true)]), true);
  });

  test("only a rule on the command itself replaces its default permissions", () => {
    assert.equal(isAllowed([role(ROLE, true)], [], false), true);
    assert.equal(isAllowed([], [role(ROLE, true)], false), false);
  });

  test("the rules of a command come before the ones of the bot", () => {
    assert.equal(isAllowed([], [role(SPACE, false)]), false);
    assert.equal(isAllowed([role(SPACE, true)], [role(SPACE, false)]), true);
  });

  test("a channel rule beats the one for all channels", () => {
    assert.equal(isAllowed([channel(SPACE, false)]), false);
    assert.equal(
      isAllowed([channel(SPACE, false), channel(CHANNEL, true)]),
      true,
    );
    assert.equal(isAllowed([], [channel(CHANNEL, false)]), false);
    assert.equal(
      isAllowed([channel(CHANNEL, true)], [channel(CHANNEL, false)]),
      true,
    );
    assert.equal(isAllowed([channel(CHANNEL, false), member(true)]), false);
  });
});
