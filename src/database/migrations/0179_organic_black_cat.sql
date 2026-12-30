CREATE TABLE "application_user_installs" (
	"userId" bigint NOT NULL,
	"applicationId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_user_installs_userId_applicationId_pk" PRIMARY KEY("userId","applicationId")
);
--> statement-breakpoint
ALTER TABLE "application_bots" ADD COLUMN "integrationTypes" smallint[] DEFAULT '{0}' NOT NULL;--> statement-breakpoint
ALTER TABLE "application_bots" ADD COLUMN "userLimit" integer DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE "application_user_installs" ADD CONSTRAINT "application_user_installs_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "application_user_installs" ADD CONSTRAINT "application_user_installs_applicationId_application_bots_applicationId_fk" FOREIGN KEY ("applicationId") REFERENCES "public"."application_bots"("applicationId") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "application_user_installs_application_idx" ON "application_user_installs" USING btree ("applicationId");