CREATE TABLE "space_member_onboarding_responses" (
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"optionId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_member_onboarding_responses_spaceId_userId_optionId_pk" PRIMARY KEY("spaceId","userId","optionId")
);
--> statement-breakpoint
CREATE TABLE "space_onboarding_options" (
	"id" bigint PRIMARY KEY NOT NULL,
	"promptId" bigint NOT NULL,
	"spaceId" bigint NOT NULL,
	"position" integer NOT NULL,
	"title" varchar(50) NOT NULL,
	"description" varchar(100),
	"emojiUnicode" text,
	"emojiId" bigint,
	"roleIds" bigint[] DEFAULT '{}' NOT NULL,
	"channelIds" bigint[] DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_onboarding_prompts" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"position" integer NOT NULL,
	"type" smallint DEFAULT 0 NOT NULL,
	"title" varchar(100) NOT NULL,
	"singleSelect" boolean DEFAULT false NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"inOnboarding" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_onboarding" (
	"spaceId" bigint PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"mode" smallint DEFAULT 0 NOT NULL,
	"defaultChannelIds" bigint[] DEFAULT '{}' NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_member_onboarding_responses" ADD CONSTRAINT "space_member_onboarding_responses_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_onboarding_responses" ADD CONSTRAINT "space_member_onboarding_responses_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_onboarding_responses" ADD CONSTRAINT "space_member_onboarding_responses_optionId_space_onboarding_options_id_fk" FOREIGN KEY ("optionId") REFERENCES "public"."space_onboarding_options"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_onboarding_options" ADD CONSTRAINT "space_onboarding_options_promptId_space_onboarding_prompts_id_fk" FOREIGN KEY ("promptId") REFERENCES "public"."space_onboarding_prompts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_onboarding_options" ADD CONSTRAINT "space_onboarding_options_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_onboarding_prompts" ADD CONSTRAINT "space_onboarding_prompts_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_onboarding" ADD CONSTRAINT "space_onboarding_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_member_onboarding_responses_user_id_idx" ON "space_member_onboarding_responses" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "space_member_onboarding_responses_option_id_idx" ON "space_member_onboarding_responses" USING btree ("optionId");--> statement-breakpoint
CREATE INDEX "space_onboarding_options_prompt_id_idx" ON "space_onboarding_options" USING btree ("promptId");--> statement-breakpoint
CREATE INDEX "space_onboarding_options_space_id_idx" ON "space_onboarding_options" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "space_onboarding_prompts_space_id_idx" ON "space_onboarding_prompts" USING btree ("spaceId");