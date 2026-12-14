import { spaceFlags, spaceDiscoveryHiddenMask } from "@mutualzz/bitfield";
import {
  db,
  spaceDiscoveryApplicationsTable,
  spaceMembersTable,
  spacesTable,
} from "@mutualzz/database";
import {
  HttpStatusCode,
  type APIDiscoverableSpace,
  type APIDiscoverableSpacesPage,
} from "@mutualzz/types";
import { canSeeNsfw } from "@mutualzz/util/nsfw";
import { getDiscoveryOnlineCounts } from "@mutualzz/util/spaceDiscovery";
import { validateDiscoverySpacesQuery } from "@mutualzz/validators";
import {
  and,
  arrayContains,
  count,
  desc,
  eq,
  ilike,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const ONLINE_SORT_CANDIDATE_LIMIT = 500;

const featuredMask =
  spaceFlags.Official | spaceFlags.Verified | spaceFlags.Partnered;

const escapeLikePattern = (value: string) =>
  value.replace(/[\\%_]/g, (character) => `\\${character}`);

const memberCountColumn = sql<number>`(
  select count(*)::int from ${spaceMembersTable}
  where ${spaceMembersTable.spaceId} = ${spacesTable.id}
)`;

const listedAtColumn = sql<Date | null>`(
  select max(${spaceDiscoveryApplicationsTable.reviewedAt}) from ${spaceDiscoveryApplicationsTable}
  where ${spaceDiscoveryApplicationsTable.spaceId} = ${spacesTable.id}
    and ${spaceDiscoveryApplicationsTable.status} = 'approved'
)`;

const listingColumns = {
  id: spacesTable.id,
  name: spacesTable.name,
  icon: spacesTable.icon,
  banner: spacesTable.banner,
  bannerColor: spacesTable.bannerColor,
  description: spacesTable.description,
  traits: spacesTable.traits,
  gameIds: spacesTable.gameIds,
  locale: spacesTable.locale,
  flags: spacesTable.flags,
  nsfw: spacesTable.nsfw,
  memberCount: memberCountColumn,
};

interface ListingRow {
  id: bigint;
  name: string;
  icon: string | null;
  banner: string | null;
  bannerColor: string | null;
  description: string | null;
  traits: APIDiscoverableSpace["traits"];
  gameIds: string[];
  locale: string | null;
  flags: bigint;
  nsfw: boolean;
  memberCount: number;
}

const serializeListing = (
  row: ListingRow,
  onlineCount: number,
): APIDiscoverableSpace => ({
  id: row.id.toString(),
  name: row.name,
  icon: row.icon,
  banner: row.banner,
  bannerColor: row.bannerColor,
  description: row.description,
  traits: row.traits ?? [],
  gameIds: row.gameIds ?? [],
  locale: row.locale,
  flags: row.flags,
  nsfw: row.nsfw,
  memberCount: Number(row.memberCount),
  onlineCount,
});

export default class DiscoveryController {
  static async listSpaces(req: Request, res: Response, next: NextFunction) {
    try {
      const { query, gameId, trait, locale, featured, sort, offset, limit } =
        validateDiscoverySpacesQuery.parse(req.query);

      const conditions: SQL[] = [
        sql`(${spacesTable.flags} & ${spaceFlags.Discoverable.toString()}::bigint) <> 0`,
        sql`(${spacesTable.flags} & ${spaceDiscoveryHiddenMask.toString()}::bigint) = 0`,
      ];

      if (!(await canSeeNsfw(req.user.id)))
        conditions.push(eq(spacesTable.nsfw, false));

      if (query) {
        const pattern = `%${escapeLikePattern(query)}%`;
        const textMatch = or(
          ilike(spacesTable.name, pattern),
          ilike(spacesTable.description, pattern),
        );
        if (textMatch) conditions.push(textMatch);
      }

      if (gameId) conditions.push(arrayContains(spacesTable.gameIds, [gameId]));

      if (trait)
        conditions.push(
          sql`exists (select 1 from jsonb_array_elements(${spacesTable.traits}) as space_trait where lower(space_trait->>'text') = lower(${trait}))`,
        );

      if (locale) conditions.push(eq(spacesTable.locale, locale));

      if (featured)
        conditions.push(
          sql`(${spacesTable.flags} & ${featuredMask.toString()}::bigint) <> 0`,
        );

      const where = and(...conditions);

      const [totalRow] = await db
        .select({ total: count() })
        .from(spacesTable)
        .where(where);
      const total = totalRow?.total ?? 0;

      let page: ListingRow[];
      let onlineCounts: Map<string, number>;

      if (sort === "online") {
        const candidates = await db
          .select(listingColumns)
          .from(spacesTable)
          .where(where)
          .orderBy(desc(memberCountColumn), desc(spacesTable.id))
          .limit(ONLINE_SORT_CANDIDATE_LIMIT);

        onlineCounts = await getDiscoveryOnlineCounts(
          candidates.map((row) => row.id.toString()),
        );

        page = candidates
          .sort(
            (first, second) =>
              (onlineCounts.get(second.id.toString()) ?? 0) -
              (onlineCounts.get(first.id.toString()) ?? 0),
          )
          .slice(offset, offset + limit);
      } else {
        page = await db
          .select(listingColumns)
          .from(spacesTable)
          .where(where)
          .orderBy(
            ...(sort === "newest"
              ? [sql`${listedAtColumn} desc nulls last`, desc(spacesTable.id)]
              : [desc(memberCountColumn), desc(spacesTable.id)]),
          )
          .offset(offset)
          .limit(limit);

        onlineCounts = await getDiscoveryOnlineCounts(
          page.map((row) => row.id.toString()),
        );
      }

      const body: APIDiscoverableSpacesPage = {
        spaces: page.map((row) =>
          serializeListing(row, onlineCounts.get(row.id.toString()) ?? 0),
        ),
        total,
      };

      res.status(HttpStatusCode.Success).json(body);
    } catch (error) {
      next(error);
    }
  }
}
