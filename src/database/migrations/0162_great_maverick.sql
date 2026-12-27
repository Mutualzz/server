ALTER TABLE "space_member_profiles" ADD COLUMN "mobileLayout" jsonb;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD COLUMN "mobileLayout" jsonb DEFAULT '[]'::jsonb NOT NULL;