import {
  db,
  linkSignalsTable,
  messagesTable,
  postsTable,
  spacesTable,
  usersTable,
} from "@mutualzz/database";
import type {
  LinkSignalDomainCount,
  LinkSignalSubjectType,
} from "@mutualzz/database";
import { Logger } from "@mutualzz/logger";
import { MessageType } from "@mutualzz/types";
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alertLinkSignal } from "./childSafety";
import { classifyBareLink } from "./fileHostDomains";
import { redis } from "./Redis";
import { Snowflake } from "./Snowflake";

const logger = new Logger({ tag: "LinkSignals" });

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RUN_LOCK_SECONDS = 23 * 60 * 60;
const BATCH_SIZE = 2000;
const FLAG_RATIO = 0.5;
const REALERT_RATIO_GROWTH = 0.2;
const TOP_DOMAIN_COUNT = 5;

export const LINK_SIGNAL_MINIMUM_TOTAL: Record<LinkSignalSubjectType, number> =
  {
    space: 50,
    user: 10,
  };

const userMessageTypes = [MessageType.Default, MessageType.Reply];

interface Tally {
  bareLinkCount: number;
  authors: Set<string>;
  domains: Map<string, number>;
}

interface Candidate {
  id: bigint;
  subjectId: bigint;
  authorId: bigint;
  content: string | null;
  attachmentCount: number;
}

const firstIdAt = (timestamp: number) =>
  (BigInt(timestamp - Snowflake.EPOCH) << 22n) - 1n;

const addToTally = (tallies: Map<string, Tally>, candidate: Candidate) => {
  const domains = classifyBareLink(
    candidate.content,
    candidate.attachmentCount,
  );
  if (!domains) return;

  const key = String(candidate.subjectId);
  let tally = tallies.get(key);
  if (!tally) {
    tally = { bareLinkCount: 0, authors: new Set(), domains: new Map() };
    tallies.set(key, tally);
  }

  tally.bareLinkCount += 1;
  tally.authors.add(String(candidate.authorId));
  for (const domain of domains)
    tally.domains.set(domain, (tally.domains.get(domain) ?? 0) + 1);
};

const tallyBatches = async (
  loadBatch: (afterId: bigint) => Promise<Candidate[]>,
  startId: bigint,
) => {
  const tallies = new Map<string, Tally>();
  let afterId = startId;

  while (true) {
    const batch = await loadBatch(afterId);
    for (const candidate of batch) addToTally(tallies, candidate);
    if (batch.length < BATCH_SIZE) break;
    afterId = batch[batch.length - 1].id;
  }

  return tallies;
};

const tallyMessages = (since: Date) =>
  tallyBatches(
    async (afterId) =>
      (await db
        .select({
          id: messagesTable.id,
          subjectId: messagesTable.spaceId,
          authorId: messagesTable.authorId,
          content: messagesTable.content,
          attachmentCount: sql<number>`jsonb_array_length(${messagesTable.attachments})`,
        })
        .from(messagesTable)
        .where(
          and(
            gt(messagesTable.id, afterId),
            gte(messagesTable.createdAt, since),
            isNotNull(messagesTable.spaceId),
            isNotNull(messagesTable.authorId),
            inArray(messagesTable.type, userMessageTypes),
            sql`${messagesTable.content} ~* 'https?://'`,
          ),
        )
        .orderBy(asc(messagesTable.id))
        .limit(BATCH_SIZE)) as Candidate[],
    firstIdAt(since.getTime()),
  );

const publishedPost = (now: Date) =>
  or(isNull(postsTable.scheduledFor), lte(postsTable.scheduledFor, now));

const tallyPosts = (since: Date, now: Date) =>
  tallyBatches(
    async (afterId) =>
      (await db
        .select({
          id: postsTable.id,
          subjectId: postsTable.authorId,
          authorId: postsTable.authorId,
          content: postsTable.content,
          attachmentCount: sql<number>`jsonb_array_length(${postsTable.attachments})`,
        })
        .from(postsTable)
        .where(
          and(
            gt(postsTable.id, afterId),
            gte(postsTable.createdAt, since),
            publishedPost(now),
            sql`${postsTable.content} ~* 'https?://'`,
          ),
        )
        .orderBy(asc(postsTable.id))
        .limit(BATCH_SIZE)) as Candidate[],
    firstIdAt(since.getTime()),
  );

const toBigInts = (ids: Iterable<string>) => [...ids].map((id) => BigInt(id));

const countMessagesPerSpace = async (spaceIds: string[], since: Date) => {
  if (spaceIds.length === 0) return new Map<string, number>();
  const rows = await db
    .select({ subjectId: messagesTable.spaceId, total: count() })
    .from(messagesTable)
    .where(
      and(
        inArray(messagesTable.spaceId, toBigInts(spaceIds)),
        gte(messagesTable.createdAt, since),
        isNotNull(messagesTable.authorId),
        inArray(messagesTable.type, userMessageTypes),
      ),
    )
    .groupBy(messagesTable.spaceId);
  return new Map(rows.map((row) => [String(row.subjectId), row.total]));
};

const countPostsPerAuthor = async (
  authorIds: string[],
  since: Date,
  now: Date,
) => {
  if (authorIds.length === 0) return new Map<string, number>();
  const rows = await db
    .select({ subjectId: postsTable.authorId, total: count() })
    .from(postsTable)
    .where(
      and(
        inArray(postsTable.authorId, toBigInts(authorIds)),
        gte(postsTable.createdAt, since),
        publishedPost(now),
      ),
    )
    .groupBy(postsTable.authorId);
  return new Map(rows.map((row) => [String(row.subjectId), row.total]));
};

const topDomainsOf = (tally: Tally): LinkSignalDomainCount[] =>
  [...tally.domains.entries()]
    .sort((first, second) => second[1] - first[1])
    .slice(0, TOP_DOMAIN_COUNT)
    .map(([domain, domainCount]) => ({ domain, count: domainCount }));

type LinkSignalAlert = (
  subjectType: LinkSignalSubjectType,
  subjectId: string,
) => Promise<unknown>;

const saveSignals = async (
  subjectType: LinkSignalSubjectType,
  tallies: Map<string, Tally>,
  totals: Map<string, number>,
  now: Date,
  alert: LinkSignalAlert,
) => {
  const existingRows = await db
    .select()
    .from(linkSignalsTable)
    .where(eq(linkSignalsTable.subjectType, subjectType));
  const existingById = new Map(
    existingRows.map((row) => [String(row.subjectId), row]),
  );

  let flaggedCount = 0;

  for (const [subjectId, tally] of tallies) {
    const total = Math.max(totals.get(subjectId) ?? 0, tally.bareLinkCount);
    const ratio = total > 0 ? tally.bareLinkCount / total : 0;
    const flagged =
      total >= LINK_SIGNAL_MINIMUM_TOTAL[subjectType] && ratio >= FLAG_RATIO;
    const existing = existingById.get(subjectId);

    const wasReviewed = existing?.reviewedAt != null;
    const grewSinceReview =
      wasReviewed &&
      ratio >= (existing?.reviewedRatio ?? 0) + REALERT_RATIO_GROWTH;
    const shouldAlert =
      flagged && (wasReviewed ? grewSinceReview : !existing?.flagged);
    const clearReview = flagged && grewSinceReview;

    if (flagged) flaggedCount += 1;

    const values = {
      total,
      bareLinkCount: tally.bareLinkCount,
      authors: subjectType === "space" ? tally.authors.size : null,
      topDomains: topDomainsOf(tally),
      flagged,
      firstFlaggedAt: flagged
        ? existing?.flagged && existing.firstFlaggedAt
          ? existing.firstFlaggedAt
          : now
        : null,
      computedAt: now,
      ...(clearReview
        ? { reviewedAt: null, reviewedById: null, reviewedRatio: null }
        : {}),
    };

    await db
      .insert(linkSignalsTable)
      .values({ subjectType, subjectId: BigInt(subjectId), ...values })
      .onConflictDoUpdate({
        target: [linkSignalsTable.subjectType, linkSignalsTable.subjectId],
        set: values,
      });

    if (shouldAlert) await alert(subjectType, subjectId);
  }

  const quietIds = existingRows
    .filter((row) => !tallies.has(String(row.subjectId)))
    .map((row) => row.subjectId);

  if (quietIds.length > 0)
    await db
      .update(linkSignalsTable)
      .set({
        total: 0,
        bareLinkCount: 0,
        authors: null,
        topDomains: [],
        flagged: false,
        firstFlaggedAt: null,
        computedAt: now,
      })
      .where(
        and(
          eq(linkSignalsTable.subjectType, subjectType),
          inArray(linkSignalsTable.subjectId, quietIds),
        ),
      );

  return flaggedCount;
};

const removeSignalsOfDeletedSubjects = async () => {
  await db
    .delete(linkSignalsTable)
    .where(
      and(
        eq(linkSignalsTable.subjectType, "space"),
        notExists(
          db
            .select({ id: spacesTable.id })
            .from(spacesTable)
            .where(eq(spacesTable.id, linkSignalsTable.subjectId)),
        ),
      ),
    );
  await db
    .delete(linkSignalsTable)
    .where(
      and(
        eq(linkSignalsTable.subjectType, "user"),
        notExists(
          db
            .select({ id: usersTable.id })
            .from(usersTable)
            .where(eq(usersTable.id, linkSignalsTable.subjectId)),
        ),
      ),
    );
};

export const computeLinkSignals = async (
  alert: LinkSignalAlert = alertLinkSignal,
) => {
  const startedAt = Date.now();
  const now = new Date(startedAt);
  const since = new Date(startedAt - WINDOW_MS);

  const spaceTallies = await tallyMessages(since);
  const spaceTotals = await countMessagesPerSpace(
    [...spaceTallies.keys()],
    since,
  );
  const flaggedSpaces = await saveSignals(
    "space",
    spaceTallies,
    spaceTotals,
    now,
    alert,
  );

  const userTallies = await tallyPosts(since, now);
  const userTotals = await countPostsPerAuthor(
    [...userTallies.keys()],
    since,
    now,
  );
  const flaggedUsers = await saveSignals(
    "user",
    userTallies,
    userTotals,
    now,
    alert,
  );

  await removeSignalsOfDeletedSubjects();

  logger.info(
    `Computed in ${Date.now() - startedAt} ms: ${spaceTallies.size} spaces (${flaggedSpaces} flagged), ${userTallies.size} users (${flaggedUsers} flagged)`,
  );

  return flaggedSpaces + flaggedUsers;
};

const linkSignalJobEnabled = () =>
  process.env.NODE_ENV === "production" ||
  process.env.LINK_SIGNALS_JOB === "true";

export const runLinkSignalsIfDue = async () => {
  if (!linkSignalJobEnabled()) return 0;

  const claimed = await redis
    .set(
      "link-signals:last-run",
      String(Date.now()),
      "EX",
      RUN_LOCK_SECONDS,
      "NX",
    )
    .catch(() => null);
  if (claimed !== "OK") return 0;

  return computeLinkSignals();
};
