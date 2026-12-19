import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import type { InboundMessage, Outbound } from "../wa/types";

/** Messaging tables every deployment has. Module tables live in each module (src/modules/kitchen/schema.ts). */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const messages = pgTable(
  "messages",
  {
    waMessageId: text("wa_message_id").primaryKey(),
    phone: text("phone").notNull(),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    type: text("type").notNull(),
    body: text("body"),
    raw: jsonb("raw_json"),
    intent: text("intent"),
    /** Who read an inbound customer message: the code rules or the model. */
    parser: text("parser", { enum: ["rules", "model"] }),
    /**
     * Outbound: "bot", or "app" when the owner typed it in the WhatsApp
     * Business app (coexistence echo). "history": imported by the one-time
     * history sync, either direction. Null on rows from before this column.
     */
    source: text("source", { enum: ["bot", "app", "history"] }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("messages_phone_dir_created").on(t.phone, t.direction, t.createdAt)],
);

export const conversationState = pgTable("conversation_state", {
  phone: text("phone").primaryKey(),
  state: text("state").notNull().default("idle"),
  context: jsonb("context_json").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Status + retry bookkeeping shared by every queue table (a module's own queue too). */
export const queueColumns = () => ({
  /** suppressed (outbox only): blocked by BOT_MODE / BOT OFF; kept for REVIEW, never sent. */
  status: text("status", { enum: ["pending", "processing", "done", "failed", "suppressed"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  /** Lease while processing; an expired lease means the worker died and the row is claimable again. */
  lockedUntil: ts("locked_until"),
  lastError: text("last_error"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * Every webhook body exactly as received, saved before the 200. The worker
 * normalizes it into inbox rows, statuses, echoes, history and contacts.
 * Unknown shapes stay here (shape "unknown") for a person to look at.
 */
export const rawWebhooks = pgTable(
  "raw_webhooks",
  {
    id: serial("id").primaryKey(),
    /** `event:<id>` for 360dialog events, else `sha256:<body hash>` (Meta redelivers identical bodies). */
    dedupeKey: text("dedupe_key").notNull().unique(),
    provider: text("provider").notNull(),
    shape: text("shape", { enum: ["meta_entry", "d360_event", "unknown"] }).notNull(),
    body: jsonb("body_json").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    ...queueColumns(),
  },
  (t) => [index("raw_webhooks_status_next").on(t.status, t.nextAttemptAt), index("raw_webhooks_received").on(t.receivedAt)],
);

/** Every inbound WhatsApp message, normalized from raw_webhooks by the worker. */
export const inbox = pgTable(
  "inbox",
  {
    id: serial("id").primaryKey(),
    waMessageId: text("wa_message_id").notNull().unique(),
    phone: text("phone").notNull(),
    payload: jsonb("payload_json").$type<InboundMessage>().notNull(),
    /** Sender's WhatsApp profile name, from the webhook's `contacts`. */
    profileName: text("profile_name"),
    ...queueColumns(),
  },
  (t) => [index("inbox_status_next").on(t.status, t.nextAttemptAt), index("inbox_phone_created").on(t.phone, t.createdAt)],
);

/** Every outbound WhatsApp message, sent by the worker with retries. */
export const outbox = pgTable(
  "outbox",
  {
    id: serial("id").primaryKey(),
    /** `<inbound wamid>:<n>` etc., so a retried handler can't queue the same reply twice. */
    idemKey: text("idem_key").notNull().unique(),
    to: text("to").notNull(),
    payload: jsonb("payload_json").$type<Outbound>().notNull(),
    ...queueColumns(),
    waMessageId: text("wa_message_id"),
    sentAt: ts("sent_at"),
  },
  (t) => [
    index("outbox_status_next").on(t.status, t.nextAttemptAt),
    index("outbox_to_created").on(t.to, t.createdAt),
    index("outbox_wa_message_id").on(t.waMessageId),
  ],
);

/**
 * Latest delivery status Meta reported for each outbound message. Its own
 * table (not outbox columns) because a status can arrive before the worker
 * has recorded the message id.
 */
export const waStatuses = pgTable("wa_statuses", {
  waMessageId: text("wa_message_id").primaryKey(),
  recipient: text("recipient").notNull(),
  status: text("status", { enum: ["sent", "delivered", "read", "failed"] }).notNull(),
  errorCode: integer("error_code"),
  errorText: text("error_text"),
  statusAt: ts("status_at").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** The owner's WhatsApp Business app contacts, from the coexistence contact sync. Not customers. */
export const waContacts = pgTable("wa_contacts", {
  phone: text("phone").primaryKey(),
  name: text("name"),
  syncedAt: ts("synced_at").notNull().defaultNow(),
});

/** Small shared key/value store: sync markers, alert dedupe. */
export const kv = pgTable("kv", {
  key: text("key").primaryKey(),
  value: jsonb("value_json").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});


export type InboxRow = typeof inbox.$inferSelect;
export type RawWebhookRow = typeof rawWebhooks.$inferSelect;
export type OutboxRow = typeof outbox.$inferSelect;
