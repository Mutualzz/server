ALTER TABLE "staff_actions" ADD COLUMN "spaceId" bigint;--> statement-breakpoint
CREATE INDEX "staff_action_space_id_idx" ON "staff_actions" USING btree ("spaceId");