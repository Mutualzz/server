import { getBotLogin, getBotToken } from "@mutualzz/rest/util/botAuth";
import type { RESTSession } from "@mutualzz/types";
import { redis } from "@mutualzz/util";
import type { BotSession } from "./WebSocket";

interface GatewayLogin {
  userId: string;
  restSessionId?: string;
  bot?: BotSession;
}

export const getGatewayLogin = async (
  token: string,
): Promise<GatewayLogin | null> => {
  const botToken = getBotToken(token);
  if (botToken) {
    const login = await getBotLogin(botToken);
    return login && { userId: login.userId, bot: { flags: login.flags } };
  }

  const rawSession = await redis.get(`rest:sessions:${token}`);
  if (!rawSession) return null;

  const session: RESTSession = JSON.parse(rawSession);
  return {
    userId: session.userId.toString(),
    restSessionId: session.sessionId,
  };
};
