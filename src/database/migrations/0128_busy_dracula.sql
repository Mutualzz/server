ALTER TABLE "cosmetics" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
UPDATE "cosmetics" SET "kind" = 'decoration' WHERE "kind" = 'frame';--> statement-breakpoint
UPDATE "users" SET "equippedCosmetics" = ("equippedCosmetics" - 'frame' - 'decoration') || jsonb_build_object('decoration', "equippedCosmetics" -> 'frame') WHERE "equippedCosmetics" ? 'frame';--> statement-breakpoint
UPDATE "space_members" SET "equippedCosmetics" = ("equippedCosmetics" - 'frame' - 'decoration') || jsonb_build_object('decoration', "equippedCosmetics" -> 'frame') WHERE "equippedCosmetics" ? 'frame';--> statement-breakpoint
DROP TYPE "public"."cosmetic_kind";--> statement-breakpoint
CREATE TYPE "public"."cosmetic_kind" AS ENUM('decoration', 'nameplate', 'profileEffect');--> statement-breakpoint
ALTER TABLE "cosmetics" ALTER COLUMN "kind" SET DATA TYPE "public"."cosmetic_kind" USING "kind"::"public"."cosmetic_kind";
