import { db, spaceMembersTable } from "@mutualzz/database";
import { and, eq } from "drizzle-orm";
import {
  type APISpaceMember,
  ChannelType,
  type Snowflake,
} from "@mutualzz/types";
import {
  ALL_BITS,
  applyTimeoutBits,
  applyVerificationBits,
  hasAll,
  hasAny,
  permissionFlags,
  resolveEffectiveChannelBits,
} from "@mutualzz/bitfield";
import {
  computeMemberBaseBits,
  computeMemberRoleIds,
  getChannelOverwrites,
  getEveryonePermissions,
  getParentOverwrites,
} from "./Calculations";
import {
  execNormalized,
  getChannel,
  getMemberVerificationBlock,
  getSpace,
  isSpaceInLockdown,
} from "@mutualzz/util";

export async function getMemberWithRoles(
  spaceId: Snowflake,
  userId: Snowflake,
) {
  return execNormalized<APISpaceMember>(
    db.query.spaceMembersTable.findFirst({
      where: and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, BigInt(userId)),
      ),
      with: {
        roles: {
          with: { role: true },
        },
      },
    }),
  );
}

export async function getEffectiveChannelBits(opts: {
  spaceId: Snowflake;
  channelId: Snowflake;
  userId: Snowflake;
}) {
  const { spaceId, channelId, userId } = opts;

  const space = await getSpace(spaceId);
  if (!space) return 0n;

  if (isSpaceInLockdown(space)) return 0n;

  if (BigInt(space.ownerId) === BigInt(userId)) return ALL_BITS;

  const [
    member,
    { allow: everyoneAllow, deny: everyoneDeny },
    channelOverwrites,
    parentOverwrites,
  ] = await Promise.all([
    getMemberWithRoles(spaceId, userId),
    getEveryonePermissions(spaceId),
    getChannelOverwrites(spaceId, channelId),
    getParentOverwrites(spaceId, channelId),
  ]);

  if (!member) return 0n;

  const memberRoleIds = computeMemberRoleIds(member, spaceId);
  const baseBits = computeMemberBaseBits(
    member,
    everyoneAllow,
    everyoneDeny,
    spaceId,
  );

  if (hasAny(baseBits, permissionFlags.Administrator)) return ALL_BITS;

  const verificationBlock = await getMemberVerificationBlock({
    space,
    userId,
    joinedAt: member.joinedAt,
    memberFlags: member.flags,
    baseBits,
    roleIds: memberRoleIds,
  });

  return applyVerificationBits(
    applyTimeoutBits(
      resolveEffectiveChannelBits({
        baseBits,
        userId: member.userId,
        everyoneRoleId: spaceId,
        memberRoleIds,
        parentOverwrites,
        channelOverwrites,
      }),
      member.timeoutUntil,
    ),
    verificationBlock,
  );
}

export async function canVoiceConnect(opts: {
  spaceId: Snowflake;
  channelId: Snowflake;
  userId: Snowflake;
}) {
  const channel = await getChannel(opts.channelId);
  if (
    !channel ||
    String(channel.spaceId) !== String(opts.spaceId) ||
    channel.type !== ChannelType.Voice
  )
    return false;

  const bits = await getEffectiveChannelBits(opts);
  return hasAll(bits, permissionFlags.ViewChannel | permissionFlags.Connect);
}

export async function canVoiceSpeak(opts: {
  spaceId: Snowflake;
  channelId: Snowflake;
  userId: Snowflake;
}) {
  const bits = await getEffectiveChannelBits(opts);
  return hasAny(bits, permissionFlags.Speak);
}
