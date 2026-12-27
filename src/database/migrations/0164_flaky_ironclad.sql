CREATE TABLE "space_automod_rules" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"creatorId" bigint,
	"name" varchar(100) NOT NULL,
	"eventType" smallint NOT NULL,
	"triggerType" smallint NOT NULL,
	"triggerMetadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"exemptRoleIds" text[] DEFAULT '{}' NOT NULL,
	"exemptChannelIds" text[] DEFAULT '{}' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_automod_rules" ADD CONSTRAINT "space_automod_rules_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_automod_rules" ADD CONSTRAINT "space_automod_rules_creatorId_users_id_fk" FOREIGN KEY ("creatorId") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_automod_rules_space_id_idx" ON "space_automod_rules" USING btree ("spaceId");