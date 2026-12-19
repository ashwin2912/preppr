import { index, integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { queueColumns } from "../../core/db/schema";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** Customer messages handed to the brain: a queue, and the usage log. */
export const brainEvents = pgTable(
  "brain_events",
  {
    id: serial("id").primaryKey(),
    /** `evt_<wamid>`: the id the brain sees, the same on every retry. */
    eventId: text("event_id").notNull().unique(),
    phone: text("phone").notNull(),
    name: text("name"),
    text: text("text").notNull(),
    ...queueColumns(),
    /** The brain said 202: it will answer through POST /v1/messages. */
    acceptedAt: ts("accepted_at"),
    /** A reply (or a deliberate silence) came back. */
    answeredAt: ts("answered_at"),
    latencyMs: integer("latency_ms"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
  },
  (t) => [index("brain_events_status_next").on(t.status, t.nextAttemptAt), index("brain_events_phone_created").on(t.phone, t.createdAt), index("brain_events_created").on(t.createdAt)],
);

export type BrainEvent = typeof brainEvents.$inferSelect;
