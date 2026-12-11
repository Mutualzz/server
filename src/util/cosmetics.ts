import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  cosmeticAssetsTable,
  cosmeticsTable,
  db,
  savedCosmeticsTable,
  spaceMembersTable,
  toPublicUser,
  usersTable,
} from "@mutualzz/database";
import type {
  APICosmetic,
  APICosmeticSpec,
  APIPrivateUser,
  CosmeticKind,
} from "@mutualzz/types";
import {
  COSMETIC_LAYER_TYPES_BY_KIND,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  emitEvent,
  emitUserUpdate,
  execNormalizedMany,
  getMember,
  normalizeJSON,
  Snowflake,
} from "@mutualzz/util";
import { Logger } from "@mutualzz/logger";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  copyCosmeticAssetsForOwner,
  deleteTakenDownCosmeticAssets,
} from "./cosmeticAssets.ts";
import { createNotification } from "./notifications.ts";

export { applyEquipChanges } from "./cosmeticEquip.ts";

const logger = new Logger({ tag: "Cosmetics" });

export const MAX_COSMETICS_PER_USER = 100;
export const MAX_PUBLIC_COSMETICS_PER_USER = 50;

export type CosmeticRow = typeof cosmeticsTable.$inferSelect;

export const toAPICosmetic = (row: CosmeticRow): APICosmetic =>
  normalizeJSON(row) as unknown as APICosmetic;

export const loadCosmeticRow = (cosmeticId: string) =>
  db.query.cosmeticsTable.findFirst({
    where: eq(cosmeticsTable.id, BigInt(cosmeticId)),
  });

export const loadOwnCosmeticRow = async (
  cosmeticId: string,
  userId: string,
) => {
  const row = await loadCosmeticRow(cosmeticId);

  if (!row || row.authorId !== BigInt(userId))
    throw new HttpException(HttpStatusCode.NotFound, "Cosmetic not found");

  return row;
};

export const countOwnCosmetics = async (userId: string, onlyPublic = false) => {
  const [result] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(cosmeticsTable)
    .where(
      and(
        eq(cosmeticsTable.authorId, BigInt(userId)),
        onlyPublic ? eq(cosmeticsTable.visibility, "public") : undefined,
      ),
    );

  return result?.total ?? 0;
};

const collectAssetIds = (spec?: APICosmeticSpec | null) =>
  new Set(
    (spec?.layers ?? []).flatMap((layer) =>
      layer.type === "image" ? [layer.assetId] : [],
    ),
  );

export const assertSpecFitsKind = (
  kind: CosmeticKind,
  spec: APICosmeticSpec,
) => {
  const allowed = COSMETIC_LAYER_TYPES_BY_KIND[kind];
  const invalidLayer = spec.layers.find(
    (layer) => !allowed.includes(layer.type),
  );

  if (invalidLayer)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `A ${kind} can't have a ${invalidLayer.type} layer`,
    );

  if (kind !== "profileFrame" && spec.cardRadius != null)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Only profile frames can change the card corners",
    );

  if (kind !== "profileEffect" && spec.showOnProfilePage != null)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Only profile effects can show on the profile page",
    );
};

export const assertCosmeticAssetsUsable = async (
  userId: string,
  spec: APICosmeticSpec,
  previousSpec?: APICosmeticSpec | null,
) => {
  const previousAssetIds = collectAssetIds(previousSpec);
  const addedAssetIds = [...collectAssetIds(spec)].filter(
    (assetId) => !previousAssetIds.has(assetId),
  );

  if (!addedAssetIds.length) return;

  const ownedAssets = await db
    .select({ id: cosmeticAssetsTable.id })
    .from(cosmeticAssetsTable)
    .where(
      and(
        inArray(cosmeticAssetsTable.id, addedAssetIds.map(BigInt)),
        eq(cosmeticAssetsTable.ownerId, BigInt(userId)),
      ),
    );

  if (ownedAssets.length !== addedAssetIds.length)
    throw new HttpException(HttpStatusCode.BadRequest, "Image not found");
};

export const assertCosmeticsEquippable = async (
  userId: string,
  equipped: Partial<Record<CosmeticKind, string | null | undefined>>,
) => {
  const requested = (
    Object.entries(equipped) as [CosmeticKind, string | null | undefined][]
  ).filter((entry): entry is [CosmeticKind, string] => {
    const [, cosmeticId] = entry;
    return typeof cosmeticId === "string" && cosmeticId !== "main";
  });

  if (!requested.length) return;

  const rows = await db
    .select({
      id: cosmeticsTable.id,
      kind: cosmeticsTable.kind,
      authorId: cosmeticsTable.authorId,
      status: cosmeticsTable.status,
      savedBy: savedCosmeticsTable.userId,
    })
    .from(cosmeticsTable)
    .leftJoin(
      savedCosmeticsTable,
      and(
        eq(savedCosmeticsTable.cosmeticId, cosmeticsTable.id),
        eq(savedCosmeticsTable.userId, BigInt(userId)),
      ),
    )
    .where(
      inArray(
        cosmeticsTable.id,
        requested.map(([, cosmeticId]) => BigInt(cosmeticId)),
      ),
    );

  for (const [kind, cosmeticId] of requested) {
    const row = rows.find((candidate) => candidate.id === BigInt(cosmeticId));
    const isOwn = row?.authorId === BigInt(userId);

    if (
      !row ||
      row.status !== "active" ||
      row.kind !== kind ||
      (!isOwn && row.savedBy === null)
    )
      throw new HttpException(
        HttpStatusCode.BadRequest,
        `You can't equip that ${kind}`,
      );
  }
};

export const cloneCosmetic = async (
  source: CosmeticRow,
  authorId: bigint,
  remixedFromId: bigint | null,
) => {
  const [row] = await db
    .insert(cosmeticsTable)
    .values({
      id: BigInt(Snowflake.generate()),
      authorId,
      kind: source.kind,
      name: source.name,
      description: source.description,
      spec: await copyCosmeticAssetsForOwner(
        JSON.parse(JSON.stringify(source.spec)) as APICosmeticSpec,
        authorId,
      ),
      remixedFromId,
    })
    .returning();

  if (!row)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to copy cosmetic",
    );

  return row;
};

const loadSaverIds = async (cosmeticId: bigint) =>
  (
    await db
      .select({ userId: savedCosmeticsTable.userId })
      .from(savedCosmeticsTable)
      .where(eq(savedCosmeticsTable.cosmeticId, cosmeticId))
  ).map((saver) => saver.userId);

export const notifyCosmeticChanged = async (row: CosmeticRow) => {
  const cosmetic = toAPICosmetic(row);
  const saverIds = await loadSaverIds(row.id);

  await Promise.all(
    [row.authorId, ...saverIds].map((userId) =>
      emitEvent({
        event: "CosmeticUpdate",
        user_id: userId.toString(),
        data: cosmetic,
      }),
    ),
  );
};

export const notifyCosmeticRemoved = async (row: CosmeticRow) => {
  await notifyCosmeticChanged(row);
  await deleteTakenDownCosmeticAssets(row.spec as APICosmeticSpec);
  const saverIds = await loadSaverIds(row.id);

  await Promise.all(
    [...new Set([row.authorId, ...saverIds])].map((userId) =>
      createNotification({
        userId: userId.toString(),
        type: "cosmetic_removed",
        data: { cosmeticId: row.id.toString(), cosmeticName: row.name },
      }),
    ),
  );
};

export const broadcastEquippedUser = async (user: APIPrivateUser) => {
  await Promise.all([
    emitUserUpdate(user),
    setCache("user", user.id, toPublicUser({ ...user })),
    setCache("authUser", user.id, user),
  ]);
};

export const broadcastEquippedMember = async (
  spaceId: string,
  userId: string,
) => {
  await deleteCache("spaceMember", `${spaceId}:${userId}`);
  await invalidateCache("spaceMembers", spaceId);
  await invalidateCache("spaceHydrated", spaceId);

  const member = await getMember(spaceId, userId);
  if (member)
    await emitEvent({
      event: "SpaceMemberUpdate",
      space_id: spaceId,
      data: member,
    });

  return member;
};

const swapEquippedCosmetic = async (
  userId: bigint,
  kind: CosmeticKind,
  fromId: string,
  toId: string | null,
) => {
  const nextValue = (column: typeof usersTable.equippedCosmetics) =>
    toId === null
      ? sql`${column} - ${kind}::text`
      : sql`jsonb_set(${column}, ${`{${kind}}`}::text[], ${JSON.stringify(toId)}::jsonb)`;

  const updatedUsers = await execNormalizedMany<APIPrivateUser>(
    db
      .update(usersTable)
      .set({ equippedCosmetics: nextValue(usersTable.equippedCosmetics) })
      .where(
        and(
          eq(usersTable.id, userId),
          sql`${usersTable.equippedCosmetics} ->> ${kind}::text = ${fromId}`,
        ),
      )
      .returning(),
  );

  const nextMemberValue =
    toId === null
      ? sql`${spaceMembersTable.equippedCosmetics} - ${kind}::text`
      : sql`jsonb_set(${spaceMembersTable.equippedCosmetics}, ${`{${kind}}`}::text[], ${JSON.stringify(toId)}::jsonb)`;

  const updatedMembers = await db
    .update(spaceMembersTable)
    .set({ equippedCosmetics: nextMemberValue })
    .where(
      and(
        eq(spaceMembersTable.userId, userId),
        sql`${spaceMembersTable.equippedCosmetics} ->> ${kind}::text = ${fromId}`,
      ),
    )
    .returning({ spaceId: spaceMembersTable.spaceId });

  await Promise.all([
    ...updatedUsers.map(broadcastEquippedUser),
    ...updatedMembers.map((member) =>
      broadcastEquippedMember(member.spaceId.toString(), userId.toString()),
    ),
  ]);
};

export const unequipCosmetic = (
  userId: bigint,
  kind: CosmeticKind,
  cosmeticId: string,
) => swapEquippedCosmetic(userId, kind, cosmeticId, null);

export const handOverCosmetic = async (row: CosmeticRow) => {
  const cosmeticId = row.id.toString();
  const saverIds = await loadSaverIds(row.id);

  for (const saverId of saverIds) {
    try {
      if (row.status !== "active") {
        await unequipCosmetic(saverId, row.kind, cosmeticId);
        continue;
      }

      const copy = await cloneCosmetic(row, saverId, null);
      await swapEquippedCosmetic(
        saverId,
        row.kind,
        cosmeticId,
        copy.id.toString(),
      );

      await emitEvent({
        event: "CosmeticUpdate",
        user_id: saverId.toString(),
        data: toAPICosmetic(copy),
      });
    } catch (error) {
      logger.error(
        `Failed to hand over cosmetic ${cosmeticId} to ${saverId}`,
        error,
      );
    }

    await emitEvent({
      event: "CosmeticDelete",
      user_id: saverId.toString(),
      data: { id: cosmeticId },
    });
  }

  await unequipCosmetic(row.authorId, row.kind, cosmeticId);
  await db.delete(cosmeticsTable).where(eq(cosmeticsTable.id, row.id));

  await emitEvent({
    event: "CosmeticDelete",
    user_id: row.authorId.toString(),
    data: { id: cosmeticId },
  });
};

export const handOverAuthoredCosmetics = async (userId: bigint) => {
  const rows = await db.query.cosmeticsTable.findMany({
    where: eq(cosmeticsTable.authorId, userId),
  });

  for (const row of rows) await handOverCosmetic(row);
};
