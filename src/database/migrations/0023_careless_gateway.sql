ALTER TABLE "roles" RENAME COLUMN "permissions" TO "allow";--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "deny" bigint DEFAULT 0 NOT NULL;
