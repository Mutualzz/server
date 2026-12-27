CREATE TABLE "space_member_channel_follows" (
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"channelId" bigint NOT NULL,
	"followed" boolean NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_member_channel_follows_spaceId_userId_channelId_pk" PRIMARY KEY("spaceId","userId","channelId")
);
--> statement-breakpoint
ALTER TABLE "space_member_channel_follows" ADD CONSTRAINT "space_member_channel_follows_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_channel_follows" ADD CONSTRAINT "space_member_channel_follows_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_channel_follows" ADD CONSTRAINT "space_member_channel_follows_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_member_channel_follows_user_id_idx" ON "space_member_channel_follows" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "space_member_channel_follows_channel_id_idx" ON "space_member_channel_follows" USING btree ("channelId");