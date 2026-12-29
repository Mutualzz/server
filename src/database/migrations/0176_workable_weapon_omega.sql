CREATE TABLE "application_command_permissions" (
	"spaceId" bigint NOT NULL,
	"applicationId" bigint NOT NULL,
	"commandId" bigint,
	"type" smallint NOT NULL,
	"targetId" bigint NOT NULL,
	"allow" boolean NOT NULL,
	CONSTRAINT "application_command_permissions_target_unique" UNIQUE NULLS NOT DISTINCT("spaceId","applicationId","commandId","type","targetId")
);
--> statement-breakpoint
ALTER TABLE "application_command_permissions" ADD CONSTRAINT "application_command_permissions_commandId_application_commands_id_fk" FOREIGN KEY ("commandId") REFERENCES "public"."application_commands"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "application_command_permissions" ADD CONSTRAINT "application_command_permissions_member_fkey" FOREIGN KEY ("spaceId","applicationId") REFERENCES "public"."space_members"("spaceId","userId") ON DELETE cascade ON UPDATE no action;