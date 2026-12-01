import { relations } from "drizzle-orm";
import { usersTable } from "../users";
import { spacesTable } from "./Space";
import { spacePartnerApplicationsTable } from "./SpacePartnerApplication";

export const spacePartnerApplicationRelations = relations(
    spacePartnerApplicationsTable,
    ({ one }) => ({
        space: one(spacesTable, {
            fields: [spacePartnerApplicationsTable.spaceId],
            references: [spacesTable.id],
        }),
        user: one(usersTable, {
            fields: [spacePartnerApplicationsTable.userId],
            references: [usersTable.id],
            relationName: "partnerApplicationUser",
        }),
        reviewedBy: one(usersTable, {
            fields: [spacePartnerApplicationsTable.reviewedById],
            references: [usersTable.id],
            relationName: "partnerApplicationReviewedBy",
        }),
    }),
);
