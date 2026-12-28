CREATE TABLE "team_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"chat" text NOT NULL,
	"kind" text NOT NULL,
	"command" text,
	"sender_phone" text,
	"sender_user_id" text,
	"sender_name" text,
	"role" text NOT NULL,
	"wa_message_id" text NOT NULL,
	"type" text NOT NULL,
	"text" text NOT NULL,
	"said_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"latency_ms" integer,
	"replies" integer,
	CONSTRAINT "team_events_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "team_groups" (
	"group_id" text PRIMARY KEY NOT NULL,
	"subject" text NOT NULL,
	"invite_link" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "team_events_status_next" ON "team_events" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "team_events_chat_created" ON "team_events" USING btree ("chat","created_at");