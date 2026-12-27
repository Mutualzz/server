CREATE TABLE "space_guide_resources" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"channelId" bigint NOT NULL,
	"position" integer NOT NULL,
	"title" varchar(60) NOT NULL,
	"description" varchar(200),
	"image" text
);
--> statement-breakpoint
CREATE TABLE "space_guide" (
	"spaceId" bigint PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"welcomeAuthorId" bigint,
	"welcomeMessage" varchar(300) DEFAULT '' NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_guide_todos" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"channelId" bigint NOT NULL,
	"position" integer NOT NULL,
	"title" varchar(60) NOT NULL,
	"action" smallint DEFAULT 0 NOT NULL,
	"emojiUnicode" text,
	"emojiId" bigint
);
--> statement-breakpoint
CREATE TABLE "space_member_guide_todos" (
	"todoId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"spaceId" bigint NOT NULL,
	"completedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_member_guide_todos_todoId_userId_pk" PRIMARY KEY("todoId","userId")
);
--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "guideBanner" text;--> statement-breakpoint
ALTER TABLE "space_guide_resources" ADD CONSTRAINT "space_guide_resources_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_guide_resources" ADD CONSTRAINT "space_guide_resources_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_guide" ADD CONSTRAINT "space_guide_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_guide" ADD CONSTRAINT "space_guide_welcomeAuthorId_users_id_fk" FOREIGN KEY ("welcomeAuthorId") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_guide_todos" ADD CONSTRAINT "space_guide_todos_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_guide_todos" ADD CONSTRAINT "space_guide_todos_channelId_channels_id_fk" FOREIGN KEY ("channelId") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_guide_todos" ADD CONSTRAINT "space_member_guide_todos_todoId_space_guide_todos_id_fk" FOREIGN KEY ("todoId") REFERENCES "public"."space_guide_todos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_guide_todos" ADD CONSTRAINT "space_member_guide_todos_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_member_guide_todos" ADD CONSTRAINT "space_member_guide_todos_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_guide_resources_space_id_idx" ON "space_guide_resources" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "space_guide_todos_space_id_idx" ON "space_guide_todos" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "space_guide_todos_channel_id_idx" ON "space_guide_todos" USING btree ("channelId");--> statement-breakpoint
CREATE INDEX "space_member_guide_todos_space_user_idx" ON "space_member_guide_todos" USING btree ("spaceId","userId");