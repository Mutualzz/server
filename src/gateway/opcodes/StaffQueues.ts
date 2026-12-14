import {
  appealsTable,
  childSafetyIncidentsTable,
  db,
  linkSignalsTable,
  nsfwScansTable,
  reportsTable,
  spaceDiscoveryApplicationsTable,
  spacePartnerApplicationsTable,
  supportTicketsTable,
} from "@mutualzz/database";
import type { GatewayPayload } from "@mutualzz/types";
import { gatewayNoncePayload } from "@mutualzz/validators";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { IS_TEST_ENVIRONMENT } from "@mutualzz/util/childSafety";
import type { WebSocket } from "../util/WebSocket";
import { runAsStaff } from "./StaffRequest";

export async function onStaffQueueCounts(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayNoncePayload.safeParse(d);
  if (!parsed.success) return;

  await runAsStaff(this, parsed.data.nonce, async () => {
    const [
      reports,
      appeals,
      support,
      applications,
      childSafety,
      safetyReview,
      linkSignals,
      discovery,
    ] = await Promise.all([
      db.$count(reportsTable, eq(reportsTable.status, "pending")),
      db.$count(appealsTable, eq(appealsTable.status, "pending")),
      db.$count(supportTicketsTable, eq(supportTicketsTable.status, "open")),
      db.$count(
        spacePartnerApplicationsTable,
        eq(spacePartnerApplicationsTable.status, "pending"),
      ),
      db.$count(
        childSafetyIncidentsTable,
        and(
          eq(childSafetyIncidentsTable.ncmecStatus, "failed"),
          eq(childSafetyIncidentsTable.isTest, IS_TEST_ENVIRONMENT),
          isNull(childSafetyIncidentsTable.purgedAt),
        ),
      ),
      db.$count(
        nsfwScansTable,
        and(
          inArray(nsfwScansTable.status, ["review", "failed"]),
          eq(nsfwScansTable.isTest, IS_TEST_ENVIRONMENT),
        ),
      ),
      db.$count(
        linkSignalsTable,
        and(
          eq(linkSignalsTable.flagged, true),
          isNull(linkSignalsTable.reviewedAt),
        ),
      ),
      db.$count(
        spaceDiscoveryApplicationsTable,
        eq(spaceDiscoveryApplicationsTable.status, "pending"),
      ),
    ]);

    return {
      counts: {
        reports,
        appeals,
        support,
        applications,
        childSafety,
        safetyReview,
        linkSignals,
        discovery,
      },
    };
  });
}
