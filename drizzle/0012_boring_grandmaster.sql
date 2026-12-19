CREATE TABLE "ops_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"dedupe_key" text NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"subject" text NOT NULL,
	"data_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "ops_events_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "shifts" (
	"id" serial PRIMARY KEY NOT NULL,
	"member_id" integer NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'offered' NOT NULL,
	"batch" text NOT NULL,
	"line" integer NOT NULL,
	"created_by" text NOT NULL,
	"offered_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shifts_batch_line" UNIQUE("batch","line")
);
--> statement-breakpoint
CREATE TABLE "team_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"phone" text NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"role" text DEFAULT 'staff' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"joined_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_phone_unique" UNIQUE("phone")
);
--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_member_id_team_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."team_members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ops_events_subject" ON "ops_events" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "ops_events_at" ON "ops_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "shifts_start" ON "shifts" USING btree ("start_at");--> statement-breakpoint
CREATE INDEX "shifts_member_start" ON "shifts" USING btree ("member_id","start_at");--> statement-breakpoint
CREATE UNIQUE INDEX "team_members_active_name" ON "team_members" USING btree ("name_key") WHERE "team_members"."status" = 'active';