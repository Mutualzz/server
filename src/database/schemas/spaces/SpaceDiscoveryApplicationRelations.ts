import { relations } from "drizzle-orm";
import { usersTable } from "../users";
import { spacesTable } from "./Space";
import { spaceDiscoveryApplicationsTable } from "./SpaceDiscoveryApplication";

export const spaceDiscoveryApplicationRelations = relations(
  spaceDiscoveryApplicationsTable,
  ({ one }) => ({
    space: one(spacesTable, {
      fields: [spaceDiscoveryApplicationsTable.spaceId],
      references: [spacesTable.id],
    }),
    user: one(usersTable, {
      fields: [spaceDiscoveryApplicationsTable.userId],
      references: [usersTable.id],
      relationName: "discoveryApplicationUser",
    }),
    reviewedBy: one(usersTable, {
      fields: [spaceDiscoveryApplicationsTable.reviewedById],
      references: [usersTable.id],
      relationName: "discoveryApplicationReviewedBy",
    }),
  }),
);
