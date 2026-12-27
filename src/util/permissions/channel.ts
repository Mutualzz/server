import {
  ChannelType,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  type Snowflake,
} from "@mutualzz/types";
import {
  ALL_BITS,
  applyTimeoutBits,
  applyVerificationBits,
  BitField,
  hasAll,
  hasAny,
  type PermissionFlag,
  permissionFlags,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import type { RequireMode } from "./util";
import {
  getChannel,
  getChannelOverwrites,
  getEveryoneRole,
  getMember,
  getMemberRoles,
  getSpace,
} from "../Helpers";
import { resolveSpacePermissions } from "./space";
import { getMemberVerificationBlock } from "./verification";
import { assertSpaceNotInLockdown } from "../spaceLockdown";
import { canSeeNsfw, isNsfwChannel } from "../nsfw";
import { isThreadMember } from "../threads";

const PRIVATE_THREAD_HIDDEN_BITS =
  permissionFlags.ViewChannel |
  permissionFlags.SendMessages |
  permissionFlags.ReadMessageHistory;

export const threadPermissionBits = (parentBits: bigint) =>
  hasAll(parentBits, permissionFlags.SendMessagesInThreads)
    ? parentBits | permissionFlags.SendMessages
    : parentBits & ~permissionFlags.SendMessages;

interface RequireChannelPermissionsOptions {
  channelId: Snowflake;
  userId: Snowflake;
  needed: PermissionFlag[];
  mode?: RequireMode;
}

interface ChannelPermissionResult {
  space: NonNullable<Awaited<ReturnType<typeof getSpace>>>;
  channel: NonNullable<Awaited<ReturnType<typeof getChannel>>>;
  permissions: BitField<typeof permissionFlags>;
}

export const requireChannelPermissions = async ({
  channelId,
  userId,
  needed,
  mode = "All",
}: RequireChannelPermissionsOptions): Promise<ChannelPermissionResult> => {
  const channel = await getChannel(channelId.toString());
  if (!channel)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");
  if (!channel.spaceId)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Channel is not in a space",
    );

  if (isThreadChannelType(channel.type)) {
    if (!channel.parentId)
      throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

    const parentResult = await requireChannelPermissions({
      channelId: channel.parentId,
      userId,
      needed: needed.includes("ViewChannel") ? ["ViewChannel"] : [],
    });

    let threadBits = threadPermissionBits(parentResult.permissions.bits);
    if (
      channel.type === ChannelType.PrivateThread &&
      !hasAll(threadBits, permissionFlags.ManageThreads) &&
      !(await isThreadMember(String(channel.id), String(userId)))
    )
      threadBits &= ~PRIVATE_THREAD_HIDDEN_BITS;

    const neededThreadBits = needed.reduce<bigint>(
      (acc, flag) => acc | permissionFlags[flag],
      0n,
    );
    const threadOk =
      mode === "All"
        ? hasAll(threadBits, neededThreadBits)
        : hasAny(threadBits, neededThreadBits);
    if (!threadOk)
      throw new HttpException(HttpStatusCode.Forbidden, "Missing permission");

    return {
      space: parentResult.space,
      channel,
      permissions: BitField.fromBits(permissionFlags, threadBits),
    };
  }

  const space = await getSpace(channel.spaceId);
  if (!space)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  assertSpaceNotInLockdown(space);

  if (
    needed.includes("ViewChannel") &&
    isNsfwChannel(channel, space) &&
    !(await canSeeNsfw(userId.toString()))
  )
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Age verification is required to view NSFW content",
    );

  const isOwner = BigInt(userId) === BigInt(space.ownerId);
  const member = isOwner ? null : await getMember(space.id, userId);
  if (!isOwner && !member)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Not a member of this space",
    );

  const everyoneRole = await getEveryoneRole(space.id);
  const memberRoles = await getMemberRoles(space.id, userId);

  const base = resolveSpacePermissions({
    spaceOwnerId: space.ownerId,
    userId,
    everyoneAllow: BigInt(everyoneRole?.allow ?? 0n),
    everyoneDeny: BigInt(everyoneRole?.deny ?? 0n),
    roleAllows: memberRoles.map((r) => BigInt(r.allow)),
    roleDenies: memberRoles.map((r) => BigInt(r.deny ?? 0n)),
  });

  if (BigInt(userId) === BigInt(space.ownerId))
    return { space, channel, permissions: base };
  if (base.has("Administrator"))
    return {
      space,
      channel,
      permissions: BitField.fromBits(permissionFlags, ALL_BITS),
    };

  const channelOverwrites = await getChannelOverwrites(space.id, channel.id);

  // Parent/category overwrites apply before channel overwrites.
  const parentOverwrites = channel.parentId
    ? await getChannelOverwrites(space.id, channel.parentId)
    : null;

  const verificationBlock = await getMemberVerificationBlock({
    space,
    userId,
    joinedAt: member?.joinedAt,
    memberFlags: member?.flags,
    baseBits: base.bits,
    roleIds: memberRoles.map((role) => role.id),
  });
  const effectiveBits = applyVerificationBits(
    applyTimeoutBits(
      resolveEffectiveChannelBits({
        baseBits: base.bits,
        userId: String(userId),
        everyoneRoleId: String(space.id), // @everyone == space.id
        memberRoleIds: memberRoles.map((r) => String(r.id)),
        parentOverwrites,
        channelOverwrites,
      }),
      member?.timeoutUntil,
    ),
    verificationBlock,
  );

  const permissions = BitField.fromBits(permissionFlags, effectiveBits);

  const neededBits = needed.reduce<bigint>(
    (acc, flag) => acc | permissionFlags[flag],
    0n,
  );

  const ok =
    mode === "All"
      ? hasAll(effectiveBits, neededBits)
      : hasAny(effectiveBits, neededBits);

  if (!ok)
    throw new HttpException(HttpStatusCode.Forbidden, "Missing permission");

  return { space, channel, permissions };
};
