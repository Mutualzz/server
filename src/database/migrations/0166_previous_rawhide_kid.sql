CREATE TABLE "space_insights_channel_daily" (
	"spaceId" bigint NOT NULL,
	"channelId" bigint NOT NULL,
	"day" date NOT NULL,
	"messages" integer DEFAULT 0 NOT NULL,
	"talkers" integer DEFAULT 0 NOT NULL,
	"voiceMinutes" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "space_insights_channel_daily_spaceId_day_channelId_pk" PRIMARY KEY("spaceId","day","channelId")
);
--> statement-breakpoint
CREATE TABLE "space_insights_daily" (
	"spaceId" bigint NOT NULL,
	"day" date NOT NULL,
	"members" integer DEFAULT 0 NOT NULL,
	"joins" integer DEFAULT 0 NOT NULL,
	"leaves" integer DEFAULT 0 NOT NULL,
	"kicks" integer DEFAULT 0 NOT NULL,
	"bans" integer DEFAULT 0 NOT NULL,
	"messages" integer DEFAULT 0 NOT NULL,
	"communicators" integer DEFAULT 0 NOT NULL,
	"visitors" integer DEFAULT 0 NOT NULL,
	"voiceMinutes" integer DEFAULT 0 NOT NULL,
	"voiceMembers" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "space_insights_daily_spaceId_day_pk" PRIMARY KEY("spaceId","day")
);
--> statement-breakpoint
CREATE TABLE "space_insights_rollup_days" (
	"day" date PRIMARY KEY NOT NULL,
	"complete" boolean NOT NULL,
	"rolledUpAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_insights_channel_daily" ADD CONSTRAINT "space_insights_channel_daily_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_insights_daily" ADD CONSTRAINT "space_insights_daily_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "space_insights_channel_daily_day_idx" ON "space_insights_channel_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "space_insights_daily_day_idx" ON "space_insights_daily" USING btree ("day");