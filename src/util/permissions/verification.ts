import type { Snowflake } from "@mutualzz/types";
import {
  getRulesScreeningBlock,
  getVerificationBlock,
  isVerificationExempt,
  userFlags,
  type VerificationBlock,
} from "@mutualzz/bitfield";
import { getUser } from "../Helpers";

interface VerificationSpace {
  id: Snowflake | bigint;
  ownerId: Snowflake | bigint;
  verificationLevel?: number | null;
  rulesScreeningEnabled?: boolean | null;
}

export const getMemberVerificationBlock = async ({
  space,
  userId,
  joinedAt,
  memberFlags,
  baseBits,
  roleIds,
}: {
  space: VerificationSpace;
  userId: Snowflake | bigint;
  joinedAt: Date | string | null | undefined;
  memberFlags: bigint | string | number | null | undefined;
  baseBits: bigint;
  roleIds: (Snowflake | bigint)[];
}): Promise<VerificationBlock | null> => {
  if (String(userId) === String(space.ownerId)) return null;

  const rulesBlock = getRulesScreeningBlock({
    screeningEnabled: space.rulesScreeningEnabled,
    memberFlags,
    bits: baseBits,
  });
  if (rulesBlock) return rulesBlock;

  if (!space.verificationLevel) return null;

  const extraRoleCount = roleIds.filter(
    (roleId) => String(roleId) !== String(space.id),
  ).length;
  if (isVerificationExempt(baseBits, extraRoleCount)) return null;

  const user = await getUser(String(userId), true);
  if (!user) return null;

  return getVerificationBlock({
    level: space.verificationLevel,
    emailVerified:
      (BigInt(user.flags ?? 0n) & userFlags.Verified) === userFlags.Verified,
    accountCreatedAt: user.createdAt,
    joinedAt,
  });
};
