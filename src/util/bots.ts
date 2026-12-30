import { applicationBotFlags, BitField, userFlags } from "@mutualzz/bitfield";
import {
  applicationBotsTable,
  applicationsTable,
  db,
  usersTable,
} from "@mutualzz/database";
import {
  type APIApplicationBot,
  type APIComponentRow,
  type APIPrivateUser,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { base64UrlEncode, genRandColor } from "./Common";
import { fireAndForget } from "./fireAndForget";
import { getUser } from "./Helpers";
import { emitEvent } from "./RabbitMQ";

export const generateBotToken = (applicationId: string) =>
  `${base64UrlEncode(applicationId)}.${crypto.randomBytes(32).toString("base64url")}`;

export const hashBotToken = (token: string) =>
  crypto.createHash("sha256").update(token).digest("hex");

const MAX_USERNAME_LENGTH = 32;
const USERNAME_ATTEMPTS = 20;

export const isBotAccount = (user: Pick<APIPrivateUser, "flags">) =>
  BitField.fromString(userFlags, user.flags.toString()).has("Bot");

export const requireBotForComponents = (
  user: APIPrivateUser,
  components: APIComponentRow[] | undefined,
) => {
  if (components?.length && !isBotAccount(user))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Only bots can add buttons and menus",
    );
};

export const botUsernameBase = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, MAX_USERNAME_LENGTH - 4) || "bot";

export const pickBotUsername = async (
  name: string,
  currentUsername?: string,
) => {
  const base = botUsernameBase(name);
  if (
    currentUsername?.startsWith(base) &&
    /^\d{4}$/.test(currentUsername.slice(base.length))
  )
    return currentUsername;

  for (let i = 0; i < USERNAME_ATTEMPTS; i++) {
    const digits = crypto.randomInt(10_000).toString().padStart(4, "0");
    const username = `${base}${digits}`;
    const taken = await db.query.usersTable.findFirst({
      columns: { id: true },
      where: eq(usersTable.username, username),
    });
    if (!taken) return username;
  }

  throw new HttpException(
    HttpStatusCode.BadRequest,
    "Too many bots use this name. Try another one.",
  );
};

export const botUserValues = (
  applicationId: string,
  name: string,
  username: string,
): typeof usersTable.$inferInsert => ({
  id: BigInt(applicationId),
  username,
  globalName: name,
  email: `bot-${applicationId}@bots.invalid`,
  hash: "!",
  dateOfBirth: "2000-01-01",
  accentColor: genRandColor(),
  defaultAvatar: {
    type: crypto.randomInt(0, 5),
    color: genRandColor(),
  },
  flags: userFlags.Bot,
});

export const toAPIApplicationBot = (
  bot: typeof applicationBotsTable.$inferSelect,
): APIApplicationBot => ({
  applicationId: bot.applicationId.toString(),
  flags: bot.flags.toString(),
  defaultPermissions: bot.defaultPermissions.toString(),
  integrationTypes: bot.integrationTypes,
  spaceLimit: bot.spaceLimit,
  userLimit: bot.userLimit,
});

export const loadInstallableBot = async (
  applicationId: string,
  userId: string,
) => {
  const bot = await db.query.applicationBotsTable.findFirst({
    where: eq(applicationBotsTable.applicationId, BigInt(applicationId)),
    with: { application: true },
  });
  const botUser = bot ? await getUser(applicationId) : null;

  const isPublic =
    bot && BitField.fromBits(applicationBotFlags, bot.flags).has("Public");
  const isOwner = bot?.application.ownerId === BigInt(userId);

  if (!bot || !botUser || (!isPublic && !isOwner))
    throw new HttpException(HttpStatusCode.NotFound, "Bot not found");

  return { bot, botUser };
};

export const getBotOwnerId = async (botId: string) => {
  const application = await db.query.applicationsTable.findFirst({
    columns: { ownerId: true },
    where: eq(applicationsTable.id, BigInt(botId)),
  });
  return application?.ownerId.toString() ?? null;
};

export const closeBotSessions = (botId: string) =>
  fireAndForget(
    () => emitEvent({ event: "UserForceLogout", user_id: botId, data: {} }),
    { label: "event:UserForceLogout (bot)" },
  );

export const closeOwnedBotSessions = async (ownerId: string) => {
  const bots = await db
    .select({ id: applicationBotsTable.applicationId })
    .from(applicationBotsTable)
    .innerJoin(
      applicationsTable,
      eq(applicationsTable.id, applicationBotsTable.applicationId),
    )
    .where(eq(applicationsTable.ownerId, BigInt(ownerId)));

  for (const bot of bots) closeBotSessions(bot.id.toString());
};
