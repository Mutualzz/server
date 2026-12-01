ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_discordId_unique";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN IF EXISTS "discordId";
