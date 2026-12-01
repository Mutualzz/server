CREATE TABLE "storage_deletions" (
	"folderId" text PRIMARY KEY NOT NULL,
	"targetType" text NOT NULL,
	"targetId" bigint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "storage_deletions_next_attempt_at_idx" ON "storage_deletions" USING btree ("nextAttemptAt");--> statement-breakpoint
CREATE INDEX "space_member_notification_settings_space_id_idx" ON "space_member_notification_settings" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "message_replied_to_id_idx" ON "messages" USING btree ("repliedToId") WHERE "messages"."repliedToId" is not null;--> statement-breakpoint
CREATE INDEX "message_channel_attachments_idx" ON "messages" USING btree ("channelId","id") WHERE "messages"."attachments" <> '[]'::jsonb;--> statement-breakpoint
CREATE INDEX "message_channel_embeds_idx" ON "messages" USING btree ("channelId","id") WHERE "messages"."embeds" <> '[]'::jsonb;--> statement-breakpoint
CREATE INDEX "message_channel_links_idx" ON "messages" USING btree ("channelId","id") WHERE "messages"."codedLinks" <> '[]'::jsonb or "messages"."content" ~* 'https?://';--> statement-breakpoint
CREATE INDEX "message_channel_stickers_idx" ON "messages" USING btree ("channelId","id") WHERE "messages"."expressionIds" <> '{}'::bigint[];--> statement-breakpoint
CREATE INDEX "message_bookmarks_channel_id_idx" ON "message_bookmarks" USING btree ("channelId");--> statement-breakpoint
CREATE INDEX "message_reminders_message_id_idx" ON "message_reminders" USING btree ("messageId");--> statement-breakpoint
CREATE INDEX "message_reminders_channel_id_idx" ON "message_reminders" USING btree ("channelId");--> statement-breakpoint
CREATE INDEX "scheduled_messages_channel_id_idx" ON "scheduled_messages" USING btree ("channelId");--> statement-breakpoint
CREATE INDEX "mention_dismissals_message_id_idx" ON "mention_dismissals" USING btree ("messageId");--> statement-breakpoint
CREATE INDEX "read_states_channel_id_idx" ON "read_states" USING btree ("channelId");