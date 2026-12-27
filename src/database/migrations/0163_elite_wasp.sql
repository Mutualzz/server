CREATE TABLE "space_event_interests" (
	"eventId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_event_interests_eventId_userId_pk" PRIMARY KEY("eventId","userId")
);
--> statement-breakpoint
CREATE TABLE "space_events" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"creatorId" bigint,
	"name" varchar(100) NOT NULL,
	"description" varchar(1000),
	"startsAt" timestamp with time zone NOT NULL,
	"endsAt" timestamp with time zone,
	"entityType" smallint NOT NULL,
	"channelId" bigint,
	"location" varchar(100),
	"image" text,
	"status" smallint DEFAULT 1 NOT NULL,
	"recurrence" jsonb,
	"emptySince" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_event_interests" ADD CONSTRAINT "space_event_interests_eventId_space_events_id_fk" FOREIGN KEY ("eventId") REFERENCES "public"."space_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_event_interests" ADD CONSTRAINT "space_event_interests_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_events" ADD CONSTRAINT "space_events_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_events" ADD CONSTRAINT "space_events_creatorId_users_id_fk" FOREIGN KEY ("creatorId") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_events" ADD CONSTRAINT "space_events_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_event_interests_user_id_idx" ON "space_event_interests" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "space_events_space_status_idx" ON "space_events" USING btree ("spaceId","status");--> statement-breakpoint
CREATE INDEX "space_events_status_starts_at_idx" ON "space_events" USING btree ("status","startsAt");