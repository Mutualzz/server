CREATE TABLE "space_discord_imports" (
	"spaceId" bigint NOT NULL,
	"discordGuildId" bigint NOT NULL,
	"guildName" text NOT NULL,
	"importedById" bigint,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"lastImportedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discord_imports_spaceId_discordGuildId_pk" PRIMARY KEY("spaceId","discordGuildId")
);
--> statement-breakpoint
ALTER TABLE "space_discord_imports" ADD CONSTRAINT "space_discord_imports_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_discord_imports" ADD CONSTRAINT "space_discord_imports_importedById_users_id_fk" FOREIGN KEY ("importedById") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE cascade;