ALTER TABLE "nsfw_scans" ADD COLUMN "action" text;--> statement-breakpoint
ALTER TABLE "nsfw_scans" ADD COLUMN "filePurgedAt" timestamp with time zone;