CREATE TYPE "public"."theme_status" AS ENUM('active', 'removed');--> statement-breakpoint
CREATE TYPE "public"."theme_visibility" AS ENUM('private', 'public');--> statement-breakpoint
CREATE TABLE "saved_themes" (
	"userId" bigint NOT NULL,
	"themeId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_themes_userId_themeId_pk" PRIMARY KEY("userId","themeId")
);
--> statement-breakpoint
ALTER TABLE "themes" ADD COLUMN "visibility" "theme_visibility" DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "themes" ADD COLUMN "status" "theme_status" DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "themes" ADD COLUMN "useCount" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "themes" ADD COLUMN "publishedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "themes" ADD COLUMN "remixedFromId" bigint;--> statement-breakpoint
ALTER TABLE "saved_themes" ADD CONSTRAINT "saved_themes_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_themes" ADD CONSTRAINT "saved_themes_themeId_themes_id_fk" FOREIGN KEY ("themeId") REFERENCES "public"."themes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_theme_theme_id_idx" ON "saved_themes" USING btree ("themeId");--> statement-breakpoint
ALTER TABLE "themes" ADD CONSTRAINT "themes_remixedFromId_themes_id_fk" FOREIGN KEY ("remixedFromId") REFERENCES "public"."themes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "theme_library_idx" ON "themes" USING btree ("visibility","status");--> statement-breakpoint
CREATE INDEX "theme_use_count_idx" ON "themes" USING btree ("useCount");--> statement-breakpoint
CREATE INDEX "theme_published_at_idx" ON "themes" USING btree ("publishedAt");--> statement-breakpoint
CREATE INDEX "theme_remixed_from_id_idx" ON "themes" USING btree ("remixedFromId");