ALTER TABLE "spaces" ADD COLUMN "nsfw" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ageVerifiedAt" timestamp;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ageVerificationProvider" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ageVerificationRef" text;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "nsfwEnabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "nsfw" boolean DEFAULT false NOT NULL;