import { db, spaceMembersTable } from "@mutualzz/database";
import type { APISpace } from "@mutualzz/types";
import { count, inArray } from "drizzle-orm";

export async function attachMemberCounts<
  CountedSpace extends Pick<APISpace, "id" | "memberCount">,
>(spaces: CountedSpace[]): Promise<CountedSpace[]> {
  if (spaces.length === 0) return spaces;

  const rows = await db
    .select({ spaceId: spaceMembersTable.spaceId, total: count() })
    .from(spaceMembersTable)
    .where(
      inArray(
        spaceMembersTable.spaceId,
        spaces.map((space) => BigInt(space.id)),
      ),
    )
    .groupBy(spaceMembersTable.spaceId);

  const totals = new Map(
    rows.map((row) => [row.spaceId.toString(), row.total]),
  );

  return spaces.map((space) => ({
    ...space,
    memberCount: totals.get(space.id.toString()) ?? 0,
  }));
}
