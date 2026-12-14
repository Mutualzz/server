CREATE TABLE "channel_thread_members" (
	"channelId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"joinedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_thread_members_channelId_userId_pk" PRIMARY KEY("channelId","userId")
);
--> statement-breakpoint
CREATE TABLE "channel_thread_metadata" (
	"channelId" bigint PRIMARY KEY NOT NULL,
	"ownerId" bigint,
	"starterMessageId" bigint,
	"archived" boolean DEFAULT false NOT NULL,
	"archivedAt" timestamp with time zone,
	"autoArchiveMinutes" integer DEFAULT 1440 NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"invitable" boolean DEFAULT true NOT NULL,
	"messageCount" integer DEFAULT 0 NOT NULL,
	"memberCount" integer DEFAULT 0 NOT NULL,
	"lastActivityAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "channel_space_parent_position_uq";--> statement-breakpoint
ALTER TABLE "channel_thread_members" ADD CONSTRAINT "channel_thread_members_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_thread_members" ADD CONSTRAINT "channel_thread_members_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_thread_metadata" ADD CONSTRAINT "channel_thread_metadata_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_thread_metadata" ADD CONSTRAINT "channel_thread_metadata_ownerId_users_id_fk" FOREIGN KEY ("ownerId") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_member_user_idx" ON "channel_thread_members" USING btree ("userId");--> statement-breakpoint
CREATE UNIQUE INDEX "thread_starter_message_uq" ON "channel_thread_metadata" USING btree ("starterMessageId");--> statement-breakpoint
CREATE INDEX "thread_archived_activity_idx" ON "channel_thread_metadata" USING btree ("archived","lastActivityAt");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_space_parent_position_uq" ON "channels" USING btree ("spaceId","parentId","position") WHERE "channels"."type" not in (5, 6);