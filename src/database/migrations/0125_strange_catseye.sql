ALTER TABLE "space_members" ADD COLUMN "typingEmojis" jsonb;--> statement-breakpoint
ALTER TABLE "space_member_profiles" ADD COLUMN "typingEmojis" jsonb;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "typingEmojis" jsonb;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD COLUMN "typingEmojis" jsonb;