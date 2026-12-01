CREATE TABLE "deleted_account_records" (
	"userId" bigint PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"email" text NOT NULL,
	"accountCreatedAt" timestamp NOT NULL,
	"deletedAt" timestamp DEFAULT now() NOT NULL,
	"expiresAt" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deletionScheduledAt" timestamp;--> statement-breakpoint
CREATE INDEX "deleted_account_record_expires_at_idx" ON "deleted_account_records" USING btree ("expiresAt");--> statement-breakpoint
CREATE INDEX "user_deletion_scheduled_at_idx" ON "users" USING btree ("deletionScheduledAt") WHERE "users"."deletionScheduledAt" is not null;