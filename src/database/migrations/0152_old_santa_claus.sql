CREATE TABLE "space_audit_log" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"actorId" bigint,
	"action" text NOT NULL,
	"targetId" text,
	"changes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_audit_log" ADD CONSTRAINT "space_audit_log_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "space_audit_log" ADD CONSTRAINT "space_audit_log_actorId_users_id_fk" FOREIGN KEY ("actorId") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "space_audit_log_space_id_idx" ON "space_audit_log" USING btree ("spaceId","id");--> statement-breakpoint
CREATE INDEX "space_audit_log_space_actor_idx" ON "space_audit_log" USING btree ("spaceId","actorId","id");--> statement-breakpoint
CREATE INDEX "space_audit_log_space_action_idx" ON "space_audit_log" USING btree ("spaceId","action","id");--> statement-breakpoint
CREATE INDEX "space_audit_log_created_at_idx" ON "space_audit_log" USING btree ("createdAt");