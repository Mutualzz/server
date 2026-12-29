ALTER TABLE "application_commands" ADD COLUMN "nsfw" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "confirm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "application_commands" ADD COLUMN "cooldown" integer DEFAULT 0 NOT NULL;