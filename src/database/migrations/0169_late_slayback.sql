ALTER TABLE "roles" ADD COLUMN "botUserId" bigint;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_bot_member_fkey" FOREIGN KEY ("spaceId","botUserId") REFERENCES "public"."space_members"("spaceId","userId") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_space_bot_unique" UNIQUE("spaceId","botUserId");