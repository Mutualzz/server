CREATE TABLE "space_rules" (
	"spaceId" bigint PRIMARY KEY NOT NULL,
	"rules" text[] DEFAULT '{}' NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "rulesScreeningEnabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "space_rules" ADD CONSTRAINT "space_rules_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;