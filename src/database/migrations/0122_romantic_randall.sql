CREATE TYPE "public"."font_license_kind" AS ENUM('unknown', 'ofl', 'apache', 'ufl', 'cc0', 'owned');--> statement-breakpoint
CREATE TYPE "public"."font_status" AS ENUM('active', 'removed');--> statement-breakpoint
CREATE TYPE "public"."font_visibility" AS ENUM('private', 'public');--> statement-breakpoint
CREATE TABLE "fonts" (
	"id" bigint PRIMARY KEY NOT NULL,
	"ownerId" bigint NOT NULL,
	"hash" text NOT NULL,
	"ext" text NOT NULL,
	"storageKey" text NOT NULL,
	"displayName" text NOT NULL,
	"familyName" text,
	"restricted" boolean DEFAULT false NOT NULL,
	"licenseKind" "font_license_kind" DEFAULT 'unknown' NOT NULL,
	"licenseDeclared" boolean DEFAULT false NOT NULL,
	"licenseUrl" text,
	"licenseText" text,
	"visibility" "font_visibility" DEFAULT 'private' NOT NULL,
	"status" "font_status" DEFAULT 'active' NOT NULL,
	"useCount" integer DEFAULT 0 NOT NULL,
	"publishedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saved_fonts" (
	"userId" bigint NOT NULL,
	"fontId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_fonts_userId_fontId_pk" PRIMARY KEY("userId","fontId")
);
--> statement-breakpoint
ALTER TABLE "fonts" ADD CONSTRAINT "fonts_ownerId_users_id_fk" FOREIGN KEY ("ownerId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "saved_fonts" ADD CONSTRAINT "saved_fonts_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_fonts" ADD CONSTRAINT "saved_fonts_fontId_fonts_id_fk" FOREIGN KEY ("fontId") REFERENCES "public"."fonts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "font_owner_file_uq" ON "fonts" USING btree ("ownerId","hash","ext");--> statement-breakpoint
CREATE INDEX "font_owner_id_idx" ON "fonts" USING btree ("ownerId");--> statement-breakpoint
CREATE INDEX "font_library_idx" ON "fonts" USING btree ("visibility","status");--> statement-breakpoint
CREATE INDEX "font_use_count_idx" ON "fonts" USING btree ("useCount");--> statement-breakpoint
CREATE INDEX "saved_font_font_id_idx" ON "saved_fonts" USING btree ("fontId");