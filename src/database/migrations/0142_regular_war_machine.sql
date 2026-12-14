ALTER TABLE "space_games" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "space_games" CASCADE;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "gameIds" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
CREATE INDEX "space_game_ids_idx" ON "spaces" USING gin ("gameIds");