import {
  appealsTable,
  db,
  reportsTable,
  spacePartnerApplicationsTable,
  supportTicketsTable,
} from "@mutualzz/database";
import type { GatewayPayload } from "@mutualzz/types";
import { gatewayNoncePayload } from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import type { WebSocket } from "../util/WebSocket";
import { runAsStaff } from "./StaffRequest";

export async function onStaffQueueCounts(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayNoncePayload.safeParse(d);
  if (!parsed.success) return;

  await runAsStaff(this, parsed.data.nonce, async () => {
    const [reports, appeals, support, applications] = await Promise.all([
      db.$count(reportsTable, eq(reportsTable.status, "pending")),
      db.$count(appealsTable, eq(appealsTable.status, "pending")),
      db.$count(supportTicketsTable, eq(supportTicketsTable.status, "open")),
      db.$count(
        spacePartnerApplicationsTable,
        eq(spacePartnerApplicationsTable.status, "pending"),
      ),
    ]);

    return { counts: { reports, appeals, support, applications } };
  });
}
