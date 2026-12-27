import { db, pushTokensTable } from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { sql } from "drizzle-orm";
import {
  Expo,
  type ExpoPushMessage,
  type ExpoPushTicket,
} from "expo-server-sdk";
import { bigintArray } from "./bigintArray.ts";

const logger = new Logger({ tag: "PushNotifications" });

const expoAccessToken = process.env.EXPO_ACCESS_TOKEN?.trim();

if (!expoAccessToken) {
  logger.warn(
    "EXPO_ACCESS_TOKEN is not set. Push delivery works without it unless enhanced push security is enabled in the EAS dashboard.",
  );
}

const expo = new Expo(
  expoAccessToken ? { accessToken: expoAccessToken } : undefined,
);

export async function getTokensForUsers(userIds: string[]) {
  if (userIds.length === 0) {
    return new Map<string, { token: string; platform: string }[]>();
  }

  const rows = await db
    .select({
      userId: pushTokensTable.userId,
      token: pushTokensTable.token,
      platform: pushTokensTable.platform,
    })
    .from(pushTokensTable)
    .where(sql`${pushTokensTable.userId} = ANY(${bigintArray(userIds)})`);

  const tokensByUser = new Map<string, { token: string; platform: string }[]>();

  for (const row of rows) {
    const userId = row.userId.toString();
    const existing = tokensByUser.get(userId) ?? [];
    existing.push({
      token: row.token,
      platform: row.platform,
    });
    tokensByUser.set(userId, existing);
  }

  return tokensByUser;
}

async function removeInvalidTokens(tokens: string[]) {
  if (tokens.length === 0) return;

  await db
    .delete(pushTokensTable)
    .where(
      sql`${pushTokensTable.token} = ANY(ARRAY[${sql.raw(tokens.map((token) => `'${token.replace(/'/g, "''")}'`).join(","))}]::text[])`,
    );
}

export async function deliverPushMessages(messages: ExpoPushMessage[]) {
  const validMessages = messages.filter((message) =>
    Expo.isExpoPushToken(message.to),
  );

  if (validMessages.length === 0) return;

  const chunks = expo.chunkPushNotifications(validMessages);
  const invalidTokens: string[] = [];

  for (const chunk of chunks) {
    let tickets: ExpoPushTicket[];
    try {
      tickets = await expo.sendPushNotificationsAsync(chunk);
    } catch (error) {
      logger.warn("Failed to send push notification chunk", {
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    tickets.forEach((ticket, index) => {
      if (ticket.status !== "error") return;

      const token = chunk[index]?.to;
      if (
        token &&
        typeof token === "string" &&
        ticket.details?.error === "DeviceNotRegistered"
      ) {
        invalidTokens.push(token);
        return;
      }

      if (ticket.details?.error === "InvalidCredentials") {
        logger.error(
          "Expo push rejected request. Set EXPO_ACCESS_TOKEN if enhanced push security is enabled in EAS.",
          {
            message: ticket.message,
          },
        );
      }
    });
  }

  if (invalidTokens.length > 0) {
    await removeInvalidTokens(invalidTokens);
  }
}
