import { redis } from "@mutualzz/util";
import crypto from "crypto";
import { SESSION_TTL_SECONDS } from "./Session";

interface WidgetTokenData {
  userId: string;
  sessionToken: string;
}

const widgetTokenKey = (widgetToken: string) =>
  `rest:widget-tokens:${widgetToken}`;

export const createWidgetToken = async (
  userId: string,
  sessionToken: string,
) => {
  const widgetToken = crypto
    .createHmac("sha256", process.env.SECRET as string)
    .update(`widget:${sessionToken}`)
    .digest("base64url");

  const data: WidgetTokenData = { userId, sessionToken };
  await redis.set(
    widgetTokenKey(widgetToken),
    JSON.stringify(data),
    "EX",
    SESSION_TTL_SECONDS,
  );
  return widgetToken;
};

export const verifyWidgetToken = async (widgetToken: string) => {
  const key = widgetTokenKey(widgetToken);
  const raw = await redis.get(key);
  if (!raw) return null;

  const { userId, sessionToken } = JSON.parse(raw) as WidgetTokenData;
  if (!(await redis.exists(`rest:sessions:${sessionToken}`))) {
    await redis.del(key);
    return null;
  }

  await redis.expire(key, SESSION_TTL_SECONDS);
  return userId;
};
