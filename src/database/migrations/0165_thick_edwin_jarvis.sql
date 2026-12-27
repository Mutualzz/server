CREATE TABLE "space_member_events" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"type" smallint NOT NULL,
	"source" smallint,
	"inviteCode" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_visits" (
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"day" date NOT NULL,
	"channelsViewed" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "space_visits_spaceId_day_userId_pk" PRIMARY KEY("spaceId","day","userId")
);
--> statement-breakpoint
CREATE TABLE "space_voice_sessions" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"channelId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"startedAt" timestamp with time zone NOT NULL,
	"endedAt" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "shareSpaceInsights" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "space_member_events" ADD CONSTRAINT "space_member_events_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_member_events" ADD CONSTRAINT "space_member_events_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_visits" ADD CONSTRAINT "space_visits_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_visits" ADD CONSTRAINT "space_visits_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_voice_sessions" ADD CONSTRAINT "space_voice_sessions_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_voice_sessions" ADD CONSTRAINT "space_voice_sessions_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "space_member_events_space_created_idx" ON "space_member_events" USING btree ("spaceId","createdAt");--> statement-breakpoint
CREATE INDEX "space_member_events_space_user_idx" ON "space_member_events" USING btree ("spaceId","userId","createdAt");--> statement-breakpoint
CREATE INDEX "space_member_events_created_at_idx" ON "space_member_events" USING btree ("createdAt");--> statement-breakpoint
CREATE INDEX "space_visits_day_idx" ON "space_visits" USING btree ("day");--> statement-breakpoint
CREATE INDEX "space_voice_sessions_space_ended_idx" ON "space_voice_sessions" USING btree ("spaceId","endedAt");--> statement-breakpoint
CREATE INDEX "space_voice_sessions_ended_at_idx" ON "space_voice_sessions" USING btree ("endedAt");