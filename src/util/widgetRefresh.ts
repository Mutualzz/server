import { fireAndForget } from "./fireAndForget.ts";
import { deliverPushMessages, getTokensForUsers } from "./pushDelivery.ts";
import { redis } from "./Redis";

const WATCH_TTL_SECONDS = 24 * 60 * 60;
const REFRESH_INTERVAL_MS = 60 * 1000;
const RETRY_MARGIN_MS = 250;

type WidgetScope = "messages" | "space";

const messageWatcherKey = (userId: string) => `widgets:messages:${userId}`;
const spaceWatchersKey = (spaceId: string) => `widgets:space:${spaceId}`;

export const watchMessageWidgets = (userId: string) =>
  redis.set(messageWatcherKey(userId), "1", "EX", WATCH_TTL_SECONDS);

export const watchSpaceWidget = async (userId: string, spaceId: string) => {
  const key = spaceWatchersKey(spaceId);
  await redis
    .multi()
    .zremrangebyscore(key, 0, Date.now())
    .zadd(key, Date.now() + WATCH_TTL_SECONDS * 1000, userId)
    .expire(key, WATCH_TTL_SECONDS)
    .exec();
};

const sentKeyFor = (userId: string, scope: WidgetScope) =>
  `widgets:refreshed:${scope}:${userId}`;

const scheduleRefresh = async (
  userId: string,
  scope: WidgetScope,
  waitMs: number,
) => {
  const laterKey = `${sentKeyFor(userId, scope)}:later`;
  const isScheduled = await redis.set(
    laterKey,
    "1",
    "PX",
    waitMs + RETRY_MARGIN_MS,
    "NX",
  );
  if (!isScheduled) return;

  setTimeout(() => {
    fireAndForget(
      async () => {
        await redis.del(laterKey);
        await sendRefresh([userId], scope);
      },
      { label: "push:widgets", logger: "other" },
    );
  }, waitMs).unref();
};

const claimRefresh = async (userId: string, scope: WidgetScope) => {
  const sentKey = sentKeyFor(userId, scope);
  const isFirst = await redis.set(
    sentKey,
    "1",
    "PX",
    REFRESH_INTERVAL_MS,
    "NX",
  );
  if (isFirst) return true;

  const waitMs = Math.max(await redis.pttl(sentKey), 0) + RETRY_MARGIN_MS;
  await scheduleRefresh(userId, scope, waitMs);
  return false;
};

const sendRefresh = async (userIds: string[], scope: WidgetScope) => {
  const claims = await Promise.all(
    userIds.map((userId) => claimRefresh(userId, scope)),
  );
  const claimedIds = userIds.filter((_userId, index) => claims[index]);
  if (claimedIds.length === 0) return;

  const tokens = [...(await getTokensForUsers(claimedIds)).values()].flat();
  await deliverPushMessages(
    tokens
      .filter(({ platform }) => platform === "ios")
      .map(({ token }) => ({
        to: token,
        priority: "normal",
        collapseId: `widgets:${scope}`,
        data: { pushType: "widget", widgets: scope },
        _contentAvailable: true,
      })),
  );
};

export const refreshMessageWidgets = async (userIds: string[]) => {
  if (userIds.length === 0) return;
  const watching = await redis.mget(userIds.map(messageWatcherKey));
  await sendRefresh(
    userIds.filter((_userId, index) => watching[index] !== null),
    "messages",
  );
};

export const refreshSpaceWidgets = async (
  spaceId: string,
  onlyUserIds?: string[],
) => {
  if (onlyUserIds?.length === 0) return;
  const watcherIds = await redis.zrangebyscore(
    spaceWatchersKey(spaceId),
    Date.now(),
    "+inf",
  );
  const allowedIds = onlyUserIds && new Set(onlyUserIds);
  await sendRefresh(
    watcherIds.filter((userId) => !allowedIds || allowedIds.has(userId)),
    "space",
  );
};

export const refreshWidgetsAfterRead = async (
  userId: string,
  spaceId?: string | null,
) => {
  const [hasMessageWidget, spaceExpiresAt] = await Promise.all([
    redis.exists(messageWatcherKey(userId)),
    spaceId ? redis.zscore(spaceWatchersKey(spaceId), userId) : null,
  ]);
  if (hasMessageWidget)
    await scheduleRefresh(userId, "messages", REFRESH_INTERVAL_MS);
  if (Number(spaceExpiresAt ?? 0) > Date.now())
    await scheduleRefresh(userId, "space", REFRESH_INTERVAL_MS);
};
