CREATE TABLE "channel_forum_settings" (
	"channelId" bigint PRIMARY KEY NOT NULL,
	"defaultReactionEmojiId" bigint,
	"defaultReactionEmojiName" text,
	"defaultSortOrder" smallint DEFAULT 0 NOT NULL,
	"defaultLayout" smallint DEFAULT 0 NOT NULL,
	"defaultThreadRateLimitPerUser" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channel_forum_tags" (
	"id" bigint PRIMARY KEY NOT NULL,
	"channelId" bigint NOT NULL,
	"name" text NOT NULL,
	"emojiId" bigint,
	"emojiName" text,
	"moderated" boolean DEFAULT false NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel_thread_metadata" ADD COLUMN "appliedTagIds" bigint[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_forum_settings" ADD CONSTRAINT "channel_forum_settings_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_forum_tags" ADD CONSTRAINT "channel_forum_tags_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "forum_tag_channel_idx" ON "channel_forum_tags" USING btree ("channelId");--> statement-breakpoint
CREATE INDEX "thread_applied_tags_idx" ON "channel_thread_metadata" USING gin ("appliedTagIds");