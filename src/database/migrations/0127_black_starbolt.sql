CREATE TYPE "public"."cosmetic_kind" AS ENUM('frame', 'decoration', 'nameplate', 'profileEffect');--> statement-breakpoint
CREATE TYPE "public"."cosmetic_status" AS ENUM('active', 'removed');--> statement-breakpoint
CREATE TYPE "public"."cosmetic_visibility" AS ENUM('private', 'public');--> statement-breakpoint
CREATE TABLE "cosmetic_assets" (
	"id" bigint PRIMARY KEY NOT NULL,
	"ownerId" bigint NOT NULL,
	"storageKey" text NOT NULL,
	"contentType" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"animated" boolean DEFAULT false NOT NULL,
	"size" integer NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cosmetics" (
	"id" bigint PRIMARY KEY NOT NULL,
	"authorId" bigint NOT NULL,
	"kind" "cosmetic_kind" NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"spec" jsonb NOT NULL,
	"visibility" "cosmetic_visibility" DEFAULT 'private' NOT NULL,
	"status" "cosmetic_status" DEFAULT 'active' NOT NULL,
	"useCount" integer DEFAULT 0 NOT NULL,
	"publishedAt" timestamp with time zone,
	"remixedFromId" bigint,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saved_cosmetics" (
	"userId" bigint NOT NULL,
	"cosmeticId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_cosmetics_userId_cosmeticId_pk" PRIMARY KEY("userId","cosmeticId")
);
--> statement-breakpoint
ALTER TABLE "space_members" ADD COLUMN "equippedCosmetics" jsonb;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "equippedCosmetics" jsonb;--> statement-breakpoint
ALTER TABLE "cosmetic_assets" ADD CONSTRAINT "cosmetic_assets_ownerId_users_id_fk" FOREIGN KEY ("ownerId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "cosmetics" ADD CONSTRAINT "cosmetics_authorId_users_id_fk" FOREIGN KEY ("authorId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "cosmetics" ADD CONSTRAINT "cosmetics_remixedFromId_cosmetics_id_fk" FOREIGN KEY ("remixedFromId") REFERENCES "public"."cosmetics"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_cosmetics" ADD CONSTRAINT "saved_cosmetics_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_cosmetics" ADD CONSTRAINT "saved_cosmetics_cosmeticId_cosmetics_id_fk" FOREIGN KEY ("cosmeticId") REFERENCES "public"."cosmetics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cosmetic_asset_owner_id_idx" ON "cosmetic_assets" USING btree ("ownerId");--> statement-breakpoint
CREATE INDEX "cosmetic_author_id_idx" ON "cosmetics" USING btree ("authorId");--> statement-breakpoint
CREATE INDEX "cosmetic_library_idx" ON "cosmetics" USING btree ("kind","visibility","status");--> statement-breakpoint
CREATE INDEX "cosmetic_use_count_idx" ON "cosmetics" USING btree ("useCount");--> statement-breakpoint
CREATE INDEX "cosmetic_published_at_idx" ON "cosmetics" USING btree ("publishedAt");--> statement-breakpoint
CREATE INDEX "cosmetic_remixed_from_id_idx" ON "cosmetics" USING btree ("remixedFromId");--> statement-breakpoint
CREATE INDEX "saved_cosmetic_cosmetic_id_idx" ON "saved_cosmetics" USING btree ("cosmeticId");