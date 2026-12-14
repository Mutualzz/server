CREATE TABLE "child_safety_incidents" (
	"id" bigint PRIMARY KEY NOT NULL,
	"userId" bigint NOT NULL,
	"ipAddress" text NOT NULL,
	"uploadedAt" timestamp with time zone NOT NULL,
	"filename" text NOT NULL,
	"mimeType" text NOT NULL,
	"sha256" text NOT NULL,
	"route" text NOT NULL,
	"spaceId" bigint,
	"channelId" bigint,
	"postId" bigint,
	"detector" text NOT NULL,
	"quarantineKey" text,
	"ncmecReportId" text,
	"ncmecStatus" text DEFAULT 'pending' NOT NULL,
	"ncmecAttempts" integer DEFAULT 0 NOT NULL,
	"ncmecSubmittedAt" timestamp with time zone,
	"lastError" text,
	"legalHold" boolean DEFAULT false NOT NULL,
	"legalHoldReason" text,
	"purgedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "child_safety_incidents" ADD CONSTRAINT "child_safety_incidents_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "child_safety_incidents_user_id_idx" ON "child_safety_incidents" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "child_safety_incidents_space_id_idx" ON "child_safety_incidents" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "child_safety_incidents_ncmec_status_idx" ON "child_safety_incidents" USING btree ("ncmecStatus");