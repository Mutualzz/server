CREATE TABLE "space_member_profiles" (
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"backgroundColor" text,
	"backgroundImage" text,
	"backgroundImageFit" text,
	"pageFontFamily" text,
	"theme" jsonb,
	"displayNameStyle" jsonb,
	"badgeSettings" jsonb,
	"profileMusic" jsonb,
	"blocks" jsonb,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_member_profiles_spaceId_userId_pk" PRIMARY KEY("spaceId","userId")
);
--> statement-breakpoint
CREATE TABLE "space_member_profile_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	"savedAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_members" ADD COLUMN "displayNameStyle" jsonb;--> statement-breakpoint
ALTER TABLE "space_member_profiles" ADD CONSTRAINT "space_member_profiles_member_fkey" FOREIGN KEY ("spaceId","userId") REFERENCES "public"."space_members"("spaceId","userId") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_profile_versions" ADD CONSTRAINT "space_member_profile_versions_member_fkey" FOREIGN KEY ("spaceId","userId") REFERENCES "public"."space_members"("spaceId","userId") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_member_profile_versions_member_saved_idx" ON "space_member_profile_versions" USING btree ("spaceId","userId","savedAt");