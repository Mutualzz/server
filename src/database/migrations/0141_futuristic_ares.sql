CREATE TABLE "space_games" (
	"spaceId" bigint NOT NULL,
	"gameId" text NOT NULL,
	"position" smallint NOT NULL,
	CONSTRAINT "space_games_spaceId_gameId_pk" PRIMARY KEY("spaceId","gameId")
);
--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "banner" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "bannerColor" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "inviteBackground" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "locale" text;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "traits" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "links" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "space_games" ADD CONSTRAINT "space_games_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_games_game_id_idx" ON "space_games" USING btree ("gameId");