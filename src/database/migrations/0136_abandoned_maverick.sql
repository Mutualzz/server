CREATE TABLE "nsfw_scans" (
	"id" bigint PRIMARY KEY NOT NULL,
	"targetType" text NOT NULL,
	"targetId" bigint NOT NULL,
	"itemId" text NOT NULL,
	"channelId" bigint,
	"spaceId" bigint,
	"uploaderId" bigint NOT NULL,
	"objectKey" text NOT NULL,
	"contentType" text NOT NULL,
	"sha256" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"highScore" real,
	"nsfwScore" real,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp with time zone DEFAULT now() NOT NULL,
	"lastError" text,
	"removedKey" text,
	"originalItem" jsonb,
	"reviewedById" bigint,
	"reviewedAt" timestamp with time zone,
	"isTest" boolean NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nsfw_scans" ADD CONSTRAINT "nsfw_scans_uploaderId_users_id_fk" FOREIGN KEY ("uploaderId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "nsfw_scans_queue_idx" ON "nsfw_scans" USING btree ("status","isTest","nextAttemptAt");--> statement-breakpoint
CREATE INDEX "nsfw_scans_sha256_idx" ON "nsfw_scans" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "nsfw_scans_target_idx" ON "nsfw_scans" USING btree ("targetType","targetId");--> statement-breakpoint
CREATE INDEX "nsfw_scans_uploader_id_idx" ON "nsfw_scans" USING btree ("uploaderId");