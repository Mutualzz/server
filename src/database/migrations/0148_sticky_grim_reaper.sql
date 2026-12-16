ALTER TABLE "expressions" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "expressions" ADD COLUMN "tags" text;--> statement-breakpoint
ALTER TABLE "expressions" ADD COLUMN "volume" double precision;--> statement-breakpoint
ALTER TABLE "expressions" ADD COLUMN "emojiId" bigint;--> statement-breakpoint
ALTER TABLE "expressions" ADD COLUMN "emojiName" text;--> statement-breakpoint
ALTER TABLE "expressions" ADD COLUMN "durationMs" integer;