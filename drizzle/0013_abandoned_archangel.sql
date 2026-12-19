CREATE TABLE "brain_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"phone" text NOT NULL,
	"name" text,
	"text" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"latency_ms" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	CONSTRAINT "brain_events_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE INDEX "brain_events_status_next" ON "brain_events" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "brain_events_phone_created" ON "brain_events" USING btree ("phone","created_at");--> statement-breakpoint
CREATE INDEX "brain_events_created" ON "brain_events" USING btree ("created_at");