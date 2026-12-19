import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** The control database: which businesses this service runs. Their data is in their own databases. */
export const businesses = pgTable("businesses", {
  id: serial("id").primaryKey(),
  /** Also the hostname label (`<slug>.<HOST_DOMAIN>`) and part of how secrets are sealed: never changes. */
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  status: text("status", { enum: ["active", "paused"] }).notNull().default("paused"),
  /** Meta's id of their WhatsApp number: how webhooks find the business. */
  phoneNumberId: text("phone_number_id").unique(),
  wabaId: text("waba_id"),
  /** Settings by env name (src/host/settings.ts). No secrets. */
  settings: jsonb("settings_json").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  /** Secrets by env name, each sealed with SECRETS_KEY. */
  secrets: jsonb("secrets_json").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  createdAt: ts("created_at").notNull().defaultNow(),
  /** Any change here makes the host restart that business. */
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Webhooks for a business that isn't running, or for a number nobody has. */
export const heldWebhooks = pgTable(
  "held_webhooks",
  {
    id: serial("id").primaryKey(),
    dedupeKey: text("dedupe_key").notNull().unique(),
    phoneNumberId: text("phone_number_id"),
    wabaId: text("waba_id"),
    reason: text("reason", { enum: ["unknown_number", "not_running"] }).notNull(),
    /** The exact text to store once the business runs. */
    raw: text("raw").notNull(),
    receivedAt: ts("received_at").notNull(),
    deliveredAt: ts("delivered_at"),
  },
  (t) => [index("held_webhooks_phone").on(t.phoneNumberId, t.deliveredAt)],
);

export type Business = typeof businesses.$inferSelect;
