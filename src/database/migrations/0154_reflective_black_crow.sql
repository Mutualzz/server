ALTER TABLE "spaces" ADD COLUMN "systemChannelId" bigint;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "systemChannelFlags" integer DEFAULT 0 NOT NULL;