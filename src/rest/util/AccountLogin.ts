import { BitField, userFlags } from "@mutualzz/bitfield";
import { deleteCache } from "@mutualzz/cache";
import { db, usersTable } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { eq } from "drizzle-orm";

interface LoginAccount {
  id: bigint;
  flags: bigint;
  deletionScheduledAt: Date | null;
}

export const restoreAccountForLogin = async (account: LoginAccount) => {
  const flags = BitField.fromString(userFlags, account.flags.toString());

  if (flags.has("Disabled"))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "This account has been disabled",
    );

  if (!flags.has("Deleted")) return false;

  if (!account.deletionScheduledAt)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "This account has been deleted",
    );

  await db
    .update(usersTable)
    .set({
      flags: flags.set("Deleted", false).toBigInt(),
      deletionScheduledAt: null,
    })
    .where(eq(usersTable.id, account.id));

  await Promise.all([
    deleteCache("authUser", account.id.toString()),
    deleteCache("user", account.id.toString()),
  ]);

  return true;
};
