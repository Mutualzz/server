ALTER TABLE "space_member_notification_settings" ALTER COLUMN "level" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "space_member_notification_settings" ALTER COLUMN "level" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "verificationLevel" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "defaultNotificationLevel" smallint DEFAULT 1 NOT NULL;