import {
  db,
  spaceDiscoveryApplicationsTable,
  spaceMembersTable,
  spacesTable,
  staffActionsTable,
  usersTable,
} from "@mutualzz/database";
import { setCache, invalidateCache } from "@mutualzz/cache";
import { spaceFlags, userFlags } from "@mutualzz/bitfield";
import type {
  APISpace,
  APISpaceDiscoveryApplication,
  APISpaceDiscoveryRequirement,
  APISpaceDiscoveryState,
  NotificationType,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  DISCOVERY_MIN_DESCRIPTION_LENGTH,
  DISCOVERY_MIN_MEMBERS,
  DISCOVERY_MIN_OWNER_ACCOUNT_AGE_DAYS,
  DISCOVERY_MIN_SPACE_AGE_DAYS,
  DISCOVERY_REAPPLY_DAYS,
} from "@mutualzz/validators";
import { Logger } from "@mutualzz/logger";
import dayjs from "dayjs";
import { and, count, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { PresenceService } from "@mutualzz/gateway/presence/Presence.service.ts";
import { offlineLike } from "@mutualzz/gateway/util/Calculations.ts";
import { execNormalized } from "./dbHelpers.ts";
import { fireAndForget } from "./fireAndForget.ts";
import { attachSpaceTheme } from "./Helpers.ts";
import { createNotification } from "./notifications.ts";
import { emitEvent } from "./RabbitMQ.ts";
import { redis } from "./Redis.ts";

const logger = new Logger({ tag: "SpaceDiscovery" });

const ONLINE_COUNT_TTL_SECONDS = 5 * 60;
const onlineCountKey = (spaceId: string) => `discovery:online:${spaceId}`;
const STANDING_LOOKBACK_DAYS = 30;

type DiscoveryApplicationRow =
  typeof spaceDiscoveryApplicationsTable.$inferSelect;

type DiscoverySpace = Pick<
  APISpace,
  "id" | "ownerId" | "flags" | "icon" | "description" | "createdAt"
> &
  Pick<APISpace, "traits" | "gameIds">;

export const serializeDiscoveryApplication = (
  row: DiscoveryApplicationRow,
): APISpaceDiscoveryApplication => ({
  id: row.id.toString(),
  spaceId: row.spaceId.toString(),
  userId: row.userId.toString(),
  pitch: row.pitch,
  status: row.status,
  staffResponse: row.staffResponse,
  reviewedAt: row.reviewedAt,
  createdAt: row.createdAt,
});

export const loadLatestDiscoveryApplication = (spaceId: string) =>
  db.query.spaceDiscoveryApplicationsTable.findFirst({
    where: eq(spaceDiscoveryApplicationsTable.spaceId, BigInt(spaceId)),
    orderBy: desc(spaceDiscoveryApplicationsTable.id),
  });

export const countCountedMembers = async (spaceId: string) => {
  const [row] = await db
    .select({ total: count() })
    .from(spaceMembersTable)
    .innerJoin(usersTable, eq(usersTable.id, spaceMembersTable.userId))
    .where(
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        sql`(${usersTable.flags} & ${userFlags.System}) = 0`,
      ),
    );
  return row?.total ?? 0;
};

const ownerHasCleanStanding = async (ownerId: string) => {
  const owner = await db.query.usersTable.findFirst({
    columns: { flags: true, restrictedUntil: true, createdAt: true },
    where: eq(usersTable.id, BigInt(ownerId)),
  });
  if (!owner) return { owner: null, standing: false };

  const restricted =
    owner.restrictedUntil != null &&
    dayjs(owner.restrictedUntil).isAfter(dayjs());
  const disabled = (owner.flags & userFlags.Disabled) !== 0n;

  const [recentAction] = await db
    .select({ id: staffActionsTable.id })
    .from(staffActionsTable)
    .where(
      and(
        eq(staffActionsTable.targetId, BigInt(ownerId)),
        inArray(staffActionsTable.action, ["user.restrict", "user.disable"]),
        gte(
          staffActionsTable.createdAt,
          dayjs().subtract(STANDING_LOOKBACK_DAYS, "days").toDate(),
        ),
      ),
    )
    .limit(1);

  return { owner, standing: !restricted && !disabled && !recentAction };
};

export const evaluateDiscoveryRequirements = async (
  space: DiscoverySpace,
): Promise<APISpaceDiscoveryRequirement[]> => {
  const flags = BigInt(space.flags);
  const spaceAgeDays = dayjs().diff(dayjs(space.createdAt), "days");
  const descriptionLength = space.description?.trim().length ?? 0;
  const categoryCount =
    (space.traits?.length ?? 0) + (space.gameIds?.length ?? 0);
  const spaceStanding =
    (flags &
      (spaceFlags.Lockdown | spaceFlags.Locked | spaceFlags.Archived)) ===
    0n;

  const [memberCount, { owner, standing }] = await Promise.all([
    countCountedMembers(space.id.toString()),
    ownerHasCleanStanding(space.ownerId.toString()),
  ]);

  const ownerAgeDays = owner ? dayjs().diff(dayjs(owner.createdAt), "days") : 0;

  return [
    {
      key: "spaceAge",
      met: spaceAgeDays >= DISCOVERY_MIN_SPACE_AGE_DAYS,
      current: spaceAgeDays,
      required: DISCOVERY_MIN_SPACE_AGE_DAYS,
    },
    {
      key: "memberCount",
      met: memberCount >= DISCOVERY_MIN_MEMBERS,
      current: memberCount,
      required: DISCOVERY_MIN_MEMBERS,
    },
    { key: "icon", met: !!space.icon },
    {
      key: "description",
      met: descriptionLength >= DISCOVERY_MIN_DESCRIPTION_LENGTH,
      current: descriptionLength,
      required: DISCOVERY_MIN_DESCRIPTION_LENGTH,
    },
    { key: "category", met: categoryCount > 0 },
    { key: "spaceStanding", met: spaceStanding },
    {
      key: "ownerAccountAge",
      met: ownerAgeDays >= DISCOVERY_MIN_OWNER_ACCOUNT_AGE_DAYS,
      current: ownerAgeDays,
      required: DISCOVERY_MIN_OWNER_ACCOUNT_AGE_DAYS,
    },
    {
      key: "ownerVerified",
      met: owner != null && (owner.flags & userFlags.Verified) !== 0n,
    },
    { key: "ownerStanding", met: standing },
  ];
};

const reapplyDate = (application: DiscoveryApplicationRow) =>
  dayjs(application.reviewedAt ?? application.createdAt).add(
    DISCOVERY_REAPPLY_DAYS,
    "days",
  );

export const discoveryReapplyBlockedUntil = (
  latest: DiscoveryApplicationRow | undefined,
) => {
  if (latest?.status !== "rejected") return null;
  const date = reapplyDate(latest);
  return dayjs().isBefore(date) ? date : null;
};

export const buildDiscoveryState = async (
  space: DiscoverySpace,
): Promise<APISpaceDiscoveryState> => {
  const [latest, requirements] = await Promise.all([
    loadLatestDiscoveryApplication(space.id.toString()),
    evaluateDiscoveryRequirements(space),
  ]);

  const blockedUntil = discoveryReapplyBlockedUntil(latest);
  const isOpen = latest?.status === "pending" || latest?.status === "approved";

  return {
    listed: (BigInt(space.flags) & spaceFlags.Discoverable) !== 0n,
    application: latest ? serializeDiscoveryApplication(latest) : null,
    requirements,
    canApply:
      !isOpen &&
      !blockedUntil &&
      requirements.every((requirement) => requirement.met),
    canReapplyAt: blockedUntil?.toISOString() ?? null,
  };
};

export const setSpaceDiscoverable = async (
  spaceId: string,
  enabled: boolean,
) => {
  const mask = spaceFlags.Discoverable.toString();

  const [row] = await db
    .update(spacesTable)
    .set({
      flags: enabled
        ? sql`${spacesTable.flags} | ${mask}::bigint`
        : sql`${spacesTable.flags} & ~(${mask}::bigint)`,
    })
    .where(eq(spacesTable.id, BigInt(spaceId)))
    .returning();

  const updatedSpace = await execNormalized<APISpace | null>(
    Promise.resolve(row ?? null),
  );
  if (!updatedSpace)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  await Promise.all([
    setCache("space", updatedSpace.id, updatedSpace),
    invalidateCache("spaceHydrated", updatedSpace.id),
  ]);

  const spaceWithTheme = await attachSpaceTheme(updatedSpace);
  fireAndForget(
    () =>
      emitEvent({
        event: "SpaceUpdate",
        space_id: updatedSpace.id,
        data: spaceWithTheme,
      }),
    { label: "event:SpaceUpdate (discovery)" },
  );

  return updatedSpace;
};

export const notifyDiscoveryOwner = (
  userId: string,
  type: Extract<NotificationType, `space_discovery_${string}`>,
  data: Record<string, string>,
) =>
  fireAndForget(
    async () => {
      await createNotification({ userId, type, data });
    },
    { label: `notification:${type}` },
  );

export const notifyStaffOfDiscoveryApplication = (
  spaceId: string,
  spaceName: string,
) =>
  fireAndForget(
    async () => {
      const staffUsers = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(sql`(${usersTable.flags} & ${userFlags.Staff}) <> 0`);

      await Promise.all(
        staffUsers.map((staffUser) =>
          createNotification({
            userId: String(staffUser.id),
            type: "space_discovery_application",
            data: { spaceId, spaceName },
          }).catch((error) =>
            logger.error(`Staff alert to ${staffUser.id} failed`, error),
          ),
        ),
      );
    },
    { label: "notification:space_discovery_application" },
  );

const computeOnlineCount = async (spaceId: string) => {
  const members = await db
    .select({ userId: spaceMembersTable.userId })
    .from(spaceMembersTable)
    .where(eq(spaceMembersTable.spaceId, BigInt(spaceId)));

  const presences = await PresenceService.getManyPublic(
    members.map((member) => member.userId.toString()),
  );

  let online = 0;
  for (const presence of presences.values())
    if (!offlineLike(presence)) online += 1;
  return online;
};

export const getDiscoveryOnlineCounts = async (spaceIds: string[]) => {
  const counts = new Map<string, number>();
  if (spaceIds.length === 0) return counts;

  const cached = await redis.mget(spaceIds.map(onlineCountKey));

  await Promise.all(
    spaceIds.map(async (spaceId, index) => {
      const cachedValue = cached[index];
      if (cachedValue != null) {
        counts.set(spaceId, Number(cachedValue));
        return;
      }

      const online = await computeOnlineCount(spaceId);
      counts.set(spaceId, online);
      await redis.set(
        onlineCountKey(spaceId),
        String(online),
        "EX",
        ONLINE_COUNT_TTL_SECONDS,
      );
    }),
  );

  return counts;
};
