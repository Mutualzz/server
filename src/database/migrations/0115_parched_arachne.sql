ALTER TABLE "staff_notes" ALTER COLUMN "targetId" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_notes" ADD COLUMN "spaceId" bigint;--> statement-breakpoint
ALTER TABLE "staff_notes" ADD CONSTRAINT "staff_notes_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "staff_note_space_id_idx" ON "staff_notes" USING btree ("spaceId");