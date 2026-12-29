CREATE TABLE "application_commands" (
	"id" bigint PRIMARY KEY NOT NULL,
	"applicationId" bigint NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"defaultPermissions" bigint DEFAULT 0 NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_commands_name_unique" UNIQUE("applicationId","name")
);
--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_applicationId_application_bots_applicationId_fk" FOREIGN KEY ("applicationId") REFERENCES "public"."application_bots"("applicationId") ON DELETE cascade ON UPDATE cascade;