import { BitField, userFlags } from "@mutualzz/bitfield";
import type { APIPrivateUser } from "@mutualzz/types";

export const isAccountBlocked = (user: Pick<APIPrivateUser, "flags">) => {
  const flags = BitField.fromString(userFlags, user.flags.toString());
  return flags.has("Disabled") || flags.has("Deleted");
};
