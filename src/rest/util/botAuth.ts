import { BitField, userFlags } from "@mutualzz/bitfield";
import { applicationBotsTable, db } from "@mutualzz/database";
import { getUser, hashBotToken } from "@mutualzz/util";
import { eq } from "drizzle-orm";

const BOT_SCHEME = /^Bot\s+/i;

export const getBotToken = (header: string) =>
  BOT_SCHEME.test(header) ? header.replace(BOT_SCHEME, "").trim() : null;

export const getBotLogin = async (token: string) => {
  const bot = await db.query.applicationBotsTable.findFirst({
    columns: { applicationId: true, flags: true },
    where: eq(applicationBotsTable.tokenHash, hashBotToken(token)),
    with: { application: { columns: { ownerId: true } } },
  });
  if (!bot) return null;

  const owner = await getUser(bot.application.ownerId.toString(), true);
  if (!owner) return null;

  const ownerFlags = BitField.fromString(userFlags, owner.flags.toString());
  if (ownerFlags.hasAny("Disabled", "Deleted")) return null;

  return { userId: bot.applicationId.toString(), owner, flags: bot.flags };
};
