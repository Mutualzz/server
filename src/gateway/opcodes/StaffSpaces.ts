import { isStaffToggleableSpaceFlag, spaceFlags } from "@mutualzz/bitfield";
import { invalidateCache, setCache } from "@mutualzz/cache";
import {
  db,
  spaceDiscoveryApplicationsTable,
  spacesTable,
  staffActionsTable,
} from "@mutualzz/database";
import type {
  APISpace,
  APIStaffAction,
  APIStaffSpace,
  GatewayPayload,
  NotificationType,
  StaffActionType,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  applySpaceLockdown,
  attachMemberCounts,
  attachSpaceTheme,
  deleteSpaceAsStaff,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  fireAndForget,
  isFounder,
  liftSpaceLockdown,
  Snowflake,
} from "@mutualzz/util";
import { createNotification } from "@mutualzz/util/notifications";
import {
  gatewayStaffSpaceActionListPayload,
  gatewayStaffSpaceDeletePayload,
  gatewayStaffSpaceFlagSetPayload,
  gatewayStaffSpaceGetPayload,
  gatewayStaffSpaceListPayload,
  gatewayStaffSpaceLockdownSetPayload,
  gatewayStaffSpaceVanitySetPayload,
  isReservedVanityCode,
  STAFF_SPACE_ACTIONS_PAGE_SIZE,
  STAFF_SPACES_PAGE_SIZE,
} from "@mutualzz/validators";
import { and, desc, eq, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { WebSocket } from "../util/WebSocket";
import { scheduleVoiceRecheck } from "../voice/VoiceRecheck";
import { ackInvalidStaffRequest, runAsStaff } from "./StaffRequest";

const MAX_BIGINT = 9223372036854775807n;

const staffSpaceColumns = {
  id: true,
  name: true,
  icon: true,
  description: true,
  ownerId: true,
  flags: true,
  nsfw: true,
  vanityCode: true,
  memberCount: true,
  createdAt: true,
} as const;

const staffUserColumns = {
  id: true,
  username: true,
  globalName: true,
  avatar: true,
} as const;

const requireToggleableFlag = (flag: string) => {
  if (!isStaffToggleableSpaceFlag(flag))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `Flag "${flag}" cannot be used here`,
    );

  return flag;
};

const toSpaceId = (query: string) => {
  if (!/^\d{5,19}$/.test(query)) return null;
  const spaceId = BigInt(query);
  return spaceId <= MAX_BIGINT ? spaceId : null;
};

const escapeLike = (query: string) =>
  query.replace(/[\\%_]/g, (character) => `\\${character}`);

async function loadStaffSpace(spaceId: string) {
  const space = await execNormalized<APIStaffSpace>(
    db.query.spacesTable.findFirst({
      columns: staffSpaceColumns,
      with: { owner: { columns: staffUserColumns } },
      where: eq(spacesTable.id, BigInt(spaceId)),
    }),
  );
  if (!space)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  const [countedSpace] = await attachMemberCounts([space]);
  return countedSpace;
}

async function publishSpaceUpdate(row: typeof spacesTable.$inferSelect | null) {
  const updatedSpace = await execNormalized<APISpace>(Promise.resolve(row));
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
    { label: "event:SpaceUpdate (staff.updateSpace)" },
  );

  return updatedSpace;
}

function notifyOwner(
  space: APISpace,
  actorId: string,
  type: Extract<NotificationType, `space_${string}`>,
  data: Record<string, string>,
) {
  const ownerId = space.ownerId.toString();
  if (ownerId === actorId.toString()) return;

  fireAndForget(
    async () => {
      await createNotification({
        userId: ownerId,
        type,
        data: { spaceId: space.id.toString(), spaceName: space.name, ...data },
      });
    },
    { label: `notification:${type}` },
  );
}

export async function onStaffSpaceList(this: WebSocket, { d }: GatewayPayload) {
  const parsed = gatewayStaffSpaceListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, query, flag, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const conditions = [];

    if (query) {
      const spaceId = toSpaceId(query);
      const pattern = `%${escapeLike(query)}%`;
      conditions.push(
        or(
          ilike(spacesTable.name, pattern),
          ilike(spacesTable.vanityCode, pattern),
          spaceId ? eq(spacesTable.id, spaceId) : undefined,
        ),
      );
    }

    if (flag) {
      const mask = spaceFlags[requireToggleableFlag(flag)].toString();
      conditions.push(sql`(${spacesTable.flags} & ${mask}::bigint) != 0`);
    }

    if (before) conditions.push(lt(spacesTable.id, BigInt(before)));

    const spaces = await execNormalizedMany<APIStaffSpace>(
      db.query.spacesTable.findMany({
        columns: staffSpaceColumns,
        with: { owner: { columns: staffUserColumns } },
        where: and(...conditions),
        orderBy: desc(spacesTable.id),
        limit: STAFF_SPACES_PAGE_SIZE + 1,
      }),
    );

    return {
      spaces: await attachMemberCounts(spaces.slice(0, STAFF_SPACES_PAGE_SIZE)),
      hasMore: spaces.length > STAFF_SPACES_PAGE_SIZE,
    };
  });
}

export async function onStaffSpaceGet(this: WebSocket, { d }: GatewayPayload) {
  const parsed = gatewayStaffSpaceGetPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, spaceId } = parsed.data;

  await runAsStaff(this, nonce, async () => ({
    space: await loadStaffSpace(spaceId),
  }));
}

export async function onStaffSpaceActionList(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceActionListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, spaceId, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const actions = await execNormalizedMany<APIStaffAction>(
      db.query.staffActionsTable.findMany({
        where: and(
          eq(staffActionsTable.spaceId, BigInt(spaceId)),
          before ? lt(staffActionsTable.id, BigInt(before)) : undefined,
        ),
        orderBy: desc(staffActionsTable.id),
        limit: STAFF_SPACE_ACTIONS_PAGE_SIZE + 1,
        with: {
          actor: { columns: staffUserColumns },
          target: { columns: staffUserColumns },
        },
      }),
    );

    return {
      actions: actions.slice(0, STAFF_SPACE_ACTIONS_PAGE_SIZE),
      hasMore: actions.length > STAFF_SPACE_ACTIONS_PAGE_SIZE,
    };
  });
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const syncDiscoveryApplication = async (
  transaction: Transaction,
  space: typeof spacesTable.$inferSelect,
  enabled: boolean,
  actorId: string,
) => {
  const review = {
    staffResponse: null,
    reviewedById: BigInt(actorId),
    reviewedAt: new Date(),
  };

  if (!enabled) {
    await transaction
      .update(spaceDiscoveryApplicationsTable)
      .set({ status: "delisted", ...review })
      .where(
        and(
          eq(spaceDiscoveryApplicationsTable.spaceId, space.id),
          eq(spaceDiscoveryApplicationsTable.status, "approved"),
        ),
      );
    return;
  }

  const [open] = await transaction
    .select({
      id: spaceDiscoveryApplicationsTable.id,
      status: spaceDiscoveryApplicationsTable.status,
    })
    .from(spaceDiscoveryApplicationsTable)
    .where(
      and(
        eq(spaceDiscoveryApplicationsTable.spaceId, space.id),
        inArray(spaceDiscoveryApplicationsTable.status, [
          "pending",
          "approved",
        ]),
      ),
    )
    .limit(1);

  if (open?.status === "approved") return;

  if (open) {
    await transaction
      .update(spaceDiscoveryApplicationsTable)
      .set({ status: "approved", ...review })
      .where(eq(spaceDiscoveryApplicationsTable.id, open.id));
    return;
  }

  await transaction.insert(spaceDiscoveryApplicationsTable).values({
    id: BigInt(Snowflake.generate()),
    spaceId: space.id,
    userId: space.ownerId,
    pitch: "",
    status: "approved",
    ...review,
  });
};

export async function applySpaceFlag(
  spaceId: string,
  flag: string,
  enabled: boolean,
  actorId: string,
) {
  const mask = spaceFlags[requireToggleableFlag(flag)].toString();
  const current = await loadStaffSpace(spaceId);
  const isSet = (BigInt(current.flags) & BigInt(mask)) !== 0n;
  if (isSet === enabled) return { spaceId, flags: current.flags };

  const updatedRow = await db.transaction(async (transaction) => {
    const [row] = await transaction
      .update(spacesTable)
      .set({
        flags: enabled
          ? sql`${spacesTable.flags} | ${mask}::bigint`
          : sql`${spacesTable.flags} & ~(${mask}::bigint)`,
      })
      .where(eq(spacesTable.id, BigInt(spaceId)))
      .returning();

    if (!row) return null;

    if (flag === "Discoverable")
      await syncDiscoveryApplication(transaction, row, enabled, actorId);

    await transaction.insert(staffActionsTable).values({
      id: BigInt(Snowflake.generate()),
      actorId: BigInt(actorId),
      targetId: row.ownerId,
      spaceId: row.id,
      action:
        `space.flag.${flag}.${enabled ? "grant" : "revoke"}` satisfies StaffActionType,
      reason: `${row.name} (${row.id})`,
    });

    return row;
  });

  const updatedSpace = await publishSpaceUpdate(updatedRow);
  notifyOwner(
    updatedSpace,
    actorId,
    enabled ? "space_flag_granted" : "space_flag_revoked",
    { flag },
  );

  return { spaceId, flags: updatedSpace.flags };
}

export async function onStaffSpaceFlagSet(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceFlagSetPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, spaceId, flag, enabled } = parsed.data;

  await runAsStaff(
    this,
    nonce,
    (actor) => applySpaceFlag(spaceId, flag, enabled, actor.id),
    "founder",
  );
}

export async function onStaffSpaceLockdownSet(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceLockdownSetPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidStaffRequest(this, d, parsed.error.issues[0]?.message);
  const { nonce, spaceId, enabled, reason } = parsed.data;

  await runAsStaff(this, nonce, async (actor) => {
    if (enabled) {
      await applySpaceLockdown(spaceId, actor.id, reason);
      scheduleVoiceRecheck(spaceId);
    } else await liftSpaceLockdown(spaceId, actor.id, reason);

    return { space: await loadStaffSpace(spaceId) };
  });
}

export async function onStaffSpaceVanitySet(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceVanitySetPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidStaffRequest(this, d, parsed.error.issues[0]?.message);
  const { nonce, spaceId, vanityCode, reason } = parsed.data;

  await runAsStaff(this, nonce, async (actor) => {
    const current = await loadStaffSpace(spaceId);
    const previousCode = current.vanityCode ?? null;
    if (previousCode === vanityCode) return { space: current };

    if (vanityCode) {
      if (isReservedVanityCode(vanityCode) && !isFounder(actor))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "Only founders can set reserved vanity codes",
        );

      const existingSpace = await db.query.spacesTable.findFirst({
        columns: { id: true },
        where: eq(spacesTable.vanityCode, vanityCode),
      });
      if (existingSpace)
        throw new HttpException(
          HttpStatusCode.Conflict,
          "This vanity code is already taken",
        );
    }

    const updatedRow = await db.transaction(async (transaction) => {
      const [row] = await transaction
        .update(spacesTable)
        .set({ vanityCode, vanityUses: 0 })
        .where(eq(spacesTable.id, BigInt(spaceId)))
        .returning();

      if (!row) return null;

      await transaction.insert(staffActionsTable).values({
        id: BigInt(Snowflake.generate()),
        actorId: BigInt(actor.id),
        targetId: row.ownerId,
        spaceId: row.id,
        action: "space.vanity_update" satisfies StaffActionType,
        reason: `${row.name}: ${previousCode ?? "-"} → ${vanityCode ?? "-"}. ${reason}`,
      });

      return row;
    });

    const updatedSpace = await publishSpaceUpdate(updatedRow);
    notifyOwner(updatedSpace, actor.id, "space_vanity_changed", {
      code: vanityCode ?? "",
    });

    return { space: await loadStaffSpace(spaceId) };
  });
}

export async function onStaffSpaceDelete(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceDeletePayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidStaffRequest(this, d, parsed.error.issues[0]?.message);
  const { nonce, spaceId, reason } = parsed.data;

  await runAsStaff(this, nonce, async (actor) => {
    const space = await db.query.spacesTable.findFirst({
      columns: {
        id: true,
        icon: true,
        banner: true,
        inviteBackground: true,
        guideBanner: true,
        name: true,
      },
      where: eq(spacesTable.id, BigInt(spaceId)),
    });
    if (!space)
      throw new HttpException(HttpStatusCode.NotFound, "Space not found");

    await deleteSpaceAsStaff(
      space,
      actor.id,
      `${space.name} (${space.id}): ${reason}`,
    );

    return { spaceId };
  });
}
