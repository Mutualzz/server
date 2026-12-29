CREATE TABLE "application_bots" (
	"applicationId" bigint PRIMARY KEY NOT NULL,
	"tokenHash" text NOT NULL,
	"flags" bigint DEFAULT 0 NOT NULL,
	"defaultPermissions" bigint DEFAULT 0 NOT NULL,
	"spaceLimit" integer DEFAULT 100 NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_bots_tokenHash_unique" UNIQUE("tokenHash")
);
--> statement-breakpoint
ALTER TABLE "application_bots" ADD CONSTRAINT "application_bots_applicationId_applications_id_fk" FOREIGN KEY ("applicationId") REFERENCES "public"."applications"("id") ON DELETE cascade ON UPDATE cascade;