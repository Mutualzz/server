import {
  db,
  messagesTable,
  postCommentsTable,
  postsTable,
  reportsTable,
  spacesTable,
  staffActionsTable,
  staffNotesTable,
  usersTable,
} from "@mutualzz/database";
import type {
  APIReport,
  APIStaffAction,
  APIStaffNote,
  GatewayPayload,
  ReportTargetType,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { execNormalized, execNormalizedMany, Snowflake } from "@mutualzz/util";
import {
  gatewayNoncePayload,
  gatewayStaffActionListPayload,
  gatewayStaffReportListPayload,
  gatewayStaffSpaceActionListPayload,
  gatewayStaffSpaceNoteAddPayload,
  STAFF_RECORDS_PAGE_SIZE,
  type StaffActionCategory,
} from "@mutualzz/validators";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  like,
  lt,
  or,
  type SQL,
} from "drizzle-orm";
import type { WebSocket } from "../util/WebSocket";
import { ackInvalidStaffRequest, runAsStaff } from "./StaffRequest";

const staffUserColumns = {
  id: true,
  username: true,
  globalName: true,
  avatar: true,
} as const;

const categoryPatterns: Record<StaffActionCategory, string> = {
  users: "user.%",
  spaces: "space.%",
  content: "content.%",
  reports: "report.%",
  changelogs: "changelog.%",
  status: "status.%",
};

function paginate<Row>(rows: Row[]) {
  return {
    rows: rows.slice(0, STAFF_RECORDS_PAGE_SIZE),
    hasMore: rows.length > STAFF_RECORDS_PAGE_SIZE,
  };
}

const isReportType = (type: ReportTargetType) =>
  eq(reportsTable.targetType, type);

function reportsAboutUser(userId: bigint): SQL | undefined {
  return or(
    and(isReportType("user"), eq(reportsTable.targetId, userId)),
    and(
      isReportType("message"),
      exists(
        db
          .select({ id: messagesTable.id })
          .from(messagesTable)
          .where(
            and(
              eq(messagesTable.id, reportsTable.targetId),
              eq(messagesTable.authorId, userId),
            ),
          ),
      ),
    ),
    and(
      isReportType("post"),
      exists(
        db
          .select({ id: postsTable.id })
          .from(postsTable)
          .where(
            and(
              eq(postsTable.id, reportsTable.targetId),
              eq(postsTable.authorId, userId),
            ),
          ),
      ),
    ),
    and(
      isReportType("comment"),
      exists(
        db
          .select({ id: postCommentsTable.id })
          .from(postCommentsTable)
          .where(
            and(
              eq(postCommentsTable.id, reportsTable.targetId),
              eq(postCommentsTable.authorId, userId),
            ),
          ),
      ),
    ),
    and(
      isReportType("space"),
      exists(
        db
          .select({ id: spacesTable.id })
          .from(spacesTable)
          .where(
            and(
              eq(spacesTable.id, reportsTable.targetId),
              eq(spacesTable.ownerId, userId),
            ),
          ),
      ),
    ),
  );
}

export async function onStaffSpaceNoteList(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceActionListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, spaceId, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const { rows, hasMore } = paginate(
      await execNormalizedMany<APIStaffNote>(
        db.query.staffNotesTable.findMany({
          where: and(
            eq(staffNotesTable.spaceId, BigInt(spaceId)),
            before ? lt(staffNotesTable.id, BigInt(before)) : undefined,
          ),
          orderBy: desc(staffNotesTable.id),
          limit: STAFF_RECORDS_PAGE_SIZE + 1,
          with: { author: { columns: staffUserColumns } },
        }),
      ),
    );

    return { notes: rows, hasMore };
  });
}

export async function onStaffSpaceNoteAdd(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffSpaceNoteAddPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidStaffRequest(this, d, parsed.error.issues[0]?.message);
  const { nonce, spaceId, content } = parsed.data;

  await runAsStaff(this, nonce, async (actor) => {
    const space = await db.query.spacesTable.findFirst({
      columns: { id: true },
      where: eq(spacesTable.id, BigInt(spaceId)),
    });
    if (!space)
      throw new HttpException(HttpStatusCode.NotFound, "Space not found");

    const noteId = BigInt(Snowflake.generate());
    await db.insert(staffNotesTable).values({
      id: noteId,
      spaceId: space.id,
      authorId: BigInt(actor.id),
      content,
    });

    const note = await execNormalized<APIStaffNote>(
      db.query.staffNotesTable.findFirst({
        where: eq(staffNotesTable.id, noteId),
        with: { author: { columns: staffUserColumns } },
      }),
    );

    return { note };
  });
}

export async function onStaffReportList(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffReportListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, userId, spaceId, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const matches = await db
      .select({ id: reportsTable.id })
      .from(reportsTable)
      .where(
        and(
          userId ? reportsAboutUser(BigInt(userId)) : undefined,
          spaceId
            ? and(
                isReportType("space"),
                eq(reportsTable.targetId, BigInt(spaceId)),
              )
            : undefined,
          before ? lt(reportsTable.id, BigInt(before)) : undefined,
        ),
      )
      .orderBy(desc(reportsTable.id))
      .limit(STAFF_RECORDS_PAGE_SIZE + 1);

    const { rows, hasMore } = paginate(matches);
    if (rows.length === 0) return { reports: [], hasMore: false };

    const reports = await execNormalizedMany<APIReport>(
      db.query.reportsTable.findMany({
        where: inArray(
          reportsTable.id,
          rows.map((row) => row.id),
        ),
        orderBy: desc(reportsTable.id),
        with: {
          reporter: { columns: staffUserColumns },
          reviewedBy: { columns: staffUserColumns },
        },
      }),
    );

    return { reports, hasMore };
  });
}

export async function onStaffActionList(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffActionListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, actorId, category, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const { rows, hasMore } = paginate(
      await execNormalizedMany<APIStaffAction>(
        db.query.staffActionsTable.findMany({
          where: and(
            actorId
              ? eq(staffActionsTable.actorId, BigInt(actorId))
              : undefined,
            category
              ? like(staffActionsTable.action, categoryPatterns[category])
              : undefined,
            before ? lt(staffActionsTable.id, BigInt(before)) : undefined,
          ),
          orderBy: desc(staffActionsTable.id),
          limit: STAFF_RECORDS_PAGE_SIZE + 1,
          with: {
            actor: { columns: staffUserColumns },
            target: { columns: staffUserColumns },
          },
        }),
      ),
    );

    return { actions: rows, hasMore };
  });
}

export async function onStaffActorList(this: WebSocket, { d }: GatewayPayload) {
  const parsed = gatewayNoncePayload.safeParse(d);
  if (!parsed.success) return;

  await runAsStaff(this, parsed.data.nonce, async () => ({
    actors: await execNormalizedMany<APIStaffAction["actor"]>(
      db.query.usersTable.findMany({
        columns: staffUserColumns,
        where: inArray(
          usersTable.id,
          db
            .selectDistinct({ actorId: staffActionsTable.actorId })
            .from(staffActionsTable),
        ),
        orderBy: asc(usersTable.username),
      }),
    ),
  }));
}
