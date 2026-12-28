CREATE TABLE "team_businesses" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"invite_code" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "team_people" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" text NOT NULL,
	"phone" text NOT NULL,
	"name" text,
	"role" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_people_business_phone" UNIQUE("business_id","phone")
);
--> statement-breakpoint
ALTER TABLE "team_events" ADD COLUMN "business" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "team_people" ADD CONSTRAINT "team_people_business_id_team_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."team_businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "team_businesses_invite" ON "team_businesses" USING btree ("invite_code");--> statement-breakpoint
CREATE INDEX "team_businesses_created_by" ON "team_businesses" USING btree ("created_by","created_at");--> statement-breakpoint
CREATE INDEX "team_people_phone" ON "team_people" USING btree ("phone") WHERE "team_people"."status" = 'active';