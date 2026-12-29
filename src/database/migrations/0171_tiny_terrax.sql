ALTER TABLE "application_commands" DROP CONSTRAINT "application_commands_name_unique";--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "spaceId" bigint;--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_member_fkey" FOREIGN KEY ("spaceId","applicationId") REFERENCES "public"."space_members"("spaceId","userId") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_scope_unique" UNIQUE NULLS NOT DISTINCT("applicationId","spaceId","name");