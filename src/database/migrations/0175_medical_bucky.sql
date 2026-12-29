ALTER TABLE "application_commands" DROP CONSTRAINT "application_commands_scope_unique";--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "type" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_scope_unique" UNIQUE NULLS NOT DISTINCT("applicationId","spaceId","type","name");