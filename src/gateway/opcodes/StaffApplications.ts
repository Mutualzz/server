import {
  db,
  spacePartnerApplicationsTable,
  staffActionsTable,
} from "@mutualzz/database";
import type {
  APIStaffApplication,
  GatewayPayload,
  StaffActionType,
} from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  execNormalized,
  execNormalizedMany,
  fireAndForget,
  isFounder,
  Snowflake,
  attachMemberCounts,
} from "@mutualzz/util";
import { createNotification } from "@mutualzz/util/notifications";
import {
  gatewayStaffApplicationListPayload,
  gatewayStaffApplicationReviewPayload,
  PARTNER_APPLICATIONS_PAGE_SIZE,
} from "@mutualzz/validators";
import { and, desc, eq, lt } from "drizzle-orm";
import type { WebSocket } from "../util/WebSocket";
import { ackInvalidStaffRequest, runAsStaff } from "./StaffRequest";
import { applySpaceFlag } from "./StaffSpaces";

const staffUserColumns = {
  id: true,
  username: true,
  globalName: true,
  avatar: true,
} as const;

const applicationWith = {
  space: {
    columns: {
      id: true,
      name: true,
      icon: true,
      description: true,
      flags: true,
      memberCount: true,
      vanityCode: true,
    },
  },
  user: { columns: staffUserColumns },
  reviewedBy: { columns: staffUserColumns },
} as const;

async function withMemberCounts(applications: APIStaffApplication[]) {
  const spaces = await attachMemberCounts(
    applications.map((application) => application.space),
  );

  return applications.map((application, index) => ({
    ...application,
    space: spaces[index],
  }));
}

export async function onStaffApplicationList(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffApplicationListPayload.safeParse(d);
  if (!parsed.success) return ackInvalidStaffRequest(this, d);
  const { nonce, status, before } = parsed.data;

  await runAsStaff(this, nonce, async () => {
    const applications = await execNormalizedMany<APIStaffApplication>(
      db.query.spacePartnerApplicationsTable.findMany({
        where: and(
          status ? eq(spacePartnerApplicationsTable.status, status) : undefined,
          before
            ? lt(spacePartnerApplicationsTable.id, BigInt(before))
            : undefined,
        ),
        orderBy: desc(spacePartnerApplicationsTable.id),
        limit: PARTNER_APPLICATIONS_PAGE_SIZE + 1,
        with: applicationWith,
      }),
    );

    return {
      applications: await withMemberCounts(
        applications.slice(0, PARTNER_APPLICATIONS_PAGE_SIZE),
      ),
      hasMore: applications.length > PARTNER_APPLICATIONS_PAGE_SIZE,
    };
  });
}

export async function onStaffApplicationReview(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayStaffApplicationReviewPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidStaffRequest(this, d, parsed.error.issues[0]?.message);
  const { nonce, applicationId, accepted, response } = parsed.data;

  await runAsStaff(this, nonce, async (actor) => {
    if (accepted && !isFounder(actor))
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "Only founders can accept partner applications",
      );

    const reviewed = await db.transaction(async (transaction) => {
      const [row] = await transaction
        .update(spacePartnerApplicationsTable)
        .set({
          status: accepted ? "accepted" : "rejected",
          staffResponse: response || null,
          reviewedById: BigInt(actor.id),
          reviewedAt: new Date(),
        })
        .where(
          and(
            eq(spacePartnerApplicationsTable.id, BigInt(applicationId)),
            eq(spacePartnerApplicationsTable.status, "pending"),
          ),
        )
        .returning();

      if (!row)
        throw new HttpException(
          HttpStatusCode.Conflict,
          "This application was already reviewed",
        );

      if (!accepted)
        await transaction.insert(staffActionsTable).values({
          id: BigInt(Snowflake.generate()),
          actorId: BigInt(actor.id),
          targetId: row.userId,
          spaceId: row.spaceId,
          action: "space.application_reject" satisfies StaffActionType,
          reason: response || null,
        });

      return row;
    });

    const spaceId = reviewed.spaceId.toString();
    if (accepted) await applySpaceFlag(spaceId, "Partnered", true, actor.id);

    const application = await execNormalized<APIStaffApplication>(
      db.query.spacePartnerApplicationsTable.findFirst({
        where: eq(spacePartnerApplicationsTable.id, reviewed.id),
        with: applicationWith,
      }),
    );

    if (!accepted)
      fireAndForget(
        async () => {
          await createNotification({
            userId: reviewed.userId.toString(),
            type: "space_partner_rejected",
            data: { spaceId, spaceName: application?.space.name ?? "" },
          });
        },
        { label: "notification:space_partner_rejected" },
      );

    return { application };
  });
}
