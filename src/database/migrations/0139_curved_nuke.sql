CREATE TABLE "link_signals" (
	"subjectType" text NOT NULL,
	"subjectId" bigint NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"bareLinkCount" integer DEFAULT 0 NOT NULL,
	"authors" integer,
	"topDomains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"flagged" boolean DEFAULT false NOT NULL,
	"firstFlaggedAt" timestamp with time zone,
	"computedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewedAt" timestamp with time zone,
	"reviewedById" bigint,
	"reviewedRatio" real,
	CONSTRAINT "link_signals_subjectType_subjectId_pk" PRIMARY KEY("subjectType","subjectId")
);
--> statement-breakpoint
ALTER TABLE "link_signals" ADD CONSTRAINT "link_signals_reviewedById_users_id_fk" FOREIGN KEY ("reviewedById") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "link_signals_flagged_idx" ON "link_signals" USING btree ("subjectType","flagged");