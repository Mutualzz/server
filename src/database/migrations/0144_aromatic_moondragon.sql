CREATE TABLE "space_discovery_applications" (
	"id" bigint PRIMARY KEY NOT NULL,
	"spaceId" bigint NOT NULL,
	"userId" bigint NOT NULL,
	"pitch" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"staffResponse" text,
	"reviewedById" bigint,
	"reviewedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "space_discovery_applications" ADD CONSTRAINT "space_discovery_applications_spaceId_spaces_id_fk" FOREIGN KEY ("spaceId") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discovery_applications" ADD CONSTRAINT "space_discovery_applications_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discovery_applications" ADD CONSTRAINT "space_discovery_applications_reviewedById_users_id_fk" FOREIGN KEY ("reviewedById") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_discovery_application_space_id_idx" ON "space_discovery_applications" USING btree ("spaceId");--> statement-breakpoint
CREATE INDEX "space_discovery_application_status_idx" ON "space_discovery_applications" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "space_discovery_application_open_uq" ON "space_discovery_applications" USING btree ("spaceId") WHERE "space_discovery_applications"."status" in ('pending', 'approved');