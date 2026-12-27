import { setCache, deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  db,
  spaceMembersTable,
  spaceRulesTable,
  spacesTable,
} from "@mutualzz/database";
import { hasPendingRules, memberFlags } from "@mutualzz/bitfield";
import type { APISpace, APISpaceRules } from "@mutualzz/types";
import type { PutSpaceRules } from "@mutualzz/validators";
import { and, eq, sql } from "drizzle-orm";
import { execNormalized } from "./dbHelpers.ts";
import { getSpace } from "./Helpers.ts";

export async function getSpaceRules(spaceId: string): Promise<APISpaceRules> {
  const [space, row] = await Promise.all([
    getSpace(spaceId),
    db.query.spaceRulesTable.findFirst({
      columns: { rules: true },
      where: eq(spaceRulesTable.spaceId, BigInt(spaceId)),
    }),
  ]);

  return {
    spaceId,
    enabled: !!space?.rulesScreeningEnabled,
    rules: row?.rules ?? [],
  };
}

export async function saveSpaceRules(
  spaceId: string,
  body: PutSpaceRules,
): Promise<APISpace | null> {
  return db.transaction(async (tx) => {
    await tx
      .insert(spaceRulesTable)
      .values({ spaceId: BigInt(spaceId), rules: body.rules })
      .onConflictDoUpdate({
        target: spaceRulesTable.spaceId,
        set: { rules: body.rules, updatedAt: new Date() },
      });

    const updatedSpace = await execNormalized<APISpace | null>(
      tx
        .update(spacesTable)
        .set({ rulesScreeningEnabled: body.enabled })
        .where(eq(spacesTable.id, BigInt(spaceId)))
        .returning()
        .then((rows) => rows[0] ?? null),
    );
    if (updatedSpace) {
      await setCache("space", updatedSpace.id, updatedSpace);
      await invalidateCache("spaceHydrated", updatedSpace.id);
    }
    return updatedSpace;
  });
}

export async function acceptSpaceRules(spaceId: string, userId: string) {
  const member = await db.query.spaceMembersTable.findFirst({
    columns: { flags: true },
    where: and(
      eq(spaceMembersTable.spaceId, BigInt(spaceId)),
      eq(spaceMembersTable.userId, BigInt(userId)),
    ),
  });
  if (!member || !hasPendingRules(member.flags)) return false;

  await db
    .update(spaceMembersTable)
    .set({
      flags: sql`${spaceMembersTable.flags} & ~${memberFlags.PendingRules}::bigint`,
    })
    .where(
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, BigInt(userId)),
      ),
    );

  await Promise.all([
    deleteCache("spaceMember", `${spaceId}:${userId}`),
    invalidateCache("spaceMembers", spaceId),
  ]);
  return true;
}
