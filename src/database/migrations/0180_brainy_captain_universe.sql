ALTER TABLE "messages" ADD COLUMN "authorizingIntegrationOwners" jsonb;--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "integrationTypes" smallint[];--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "contexts" smallint[];--> statement-breakpoint
UPDATE "roles" SET "allow" = "allow" | 137438953472 WHERE ("flags" & 1) = 1;
