import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

/** Kitchen tables: customers, payments, menus, products, orders, customer devices. */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export type MenuItem = {
  id: string;
  name: string;
  price_cents: number;
  aliases: string[];
  /** Set when the menu was built from the product list: which product and size this line is. */
  product_id?: number;
  size?: string;
};

/** One size of a product with its price. A dish without sizes has one, labelled with its unit ("each"). */
export type ProductSize = { label: string; price_cents: number };

export type OrderLine = {
  item_id: string;
  name: string;
  qty: number;
  unit_cents: number;
  note: string | null;
};


export const customers = pgTable("customers", {
  phone: text("phone").primaryKey(),
  name: text("name"),
  area: text("area"),
  addressNote: text("address_note"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastInboundAt: ts("last_inbound_at"),
  humanTakeoverUntil: ts("human_takeover_until"),
  /** blocked: bot ignores them silently. */
  status: text("status", { enum: ["active", "blocked"] }).notNull().default("active"),
  /** Owner's free-text notes ("leave at side door"). */
  notes: text("notes"),
  /** Wants the daily "ordering is open" message (coexistence menu push). Null = never asked. */
  menuOptIn: boolean("menu_opt_in"),
  menuOptInAt: ts("menu_opt_in_at"),
  menuOptInAskedAt: ts("menu_opt_in_asked_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const PAYMENT_METHODS = ["zelle", "venmo", "cash", "card", "other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * Payment ledger. Balance owed = confirmed order totals − verified payments
 * (negative = prepaid credit). Customer-reported payments start as pending
 * until the owner verifies them.
 */
export const payments = pgTable(
  "payments",
  {
    id: serial("id").primaryKey(),
    customerPhone: text("customer_phone")
      .notNull()
      .references(() => customers.phone),
    amountCents: integer("amount_cents").notNull(),
    method: text("method", { enum: PAYMENT_METHODS }).notNull(),
    status: text("status", { enum: ["pending", "verified", "rejected"] }).notNull().default("pending"),
    source: text("source", { enum: ["customer", "owner"] }).notNull(),
    /** The customer's message that reported it, if any. */
    messageId: text("message_id").unique(),
    note: text("note"),
    createdAt: ts("created_at").notNull().defaultNow(),
    verifiedAt: ts("verified_at"),
    /** Owner number that verified or rejected it. */
    verifiedBy: text("verified_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("payments_customer").on(t.customerPhone), index("payments_status").on(t.status)],
);

export const menus = pgTable("menus", {
  id: serial("id").primaryKey(),
  date: text("date").notNull().unique(),
  items: jsonb("items_json").$type<MenuItem[]>().notNull(),
  cutoffAt: ts("cutoff_at").notNull(),
  status: text("status", { enum: ["draft", "active", "closed"] }).notNull().default("draft"),
  summarySentAt: ts("summary_sent_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** The kitchen's standing product list (dishes and their sizes); daily menus are picked from it. */
export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  /** Lowercased, single-spaced name: one product per name. */
  nameKey: text("name_key").notNull().unique(),
  sizes: jsonb("sizes_json").$type<ProductSize[]>().notNull(),
  aliases: jsonb("aliases").$type<string[]>().notNull().default([]),
  active: boolean("active").notNull().default(true),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const orders = pgTable(
  "orders",
  {
    id: serial("id").primaryKey(),
    menuId: integer("menu_id")
      .notNull()
      .references(() => menus.id),
    customerPhone: text("customer_phone")
      .notNull()
      .references(() => customers.phone),
    lines: jsonb("lines_json").$type<OrderLine[]>().notNull(),
    totalCents: integer("total_cents").notNull(),
    status: text("status", { enum: ["draft", "confirmed", "cancelled"] })
      .notNull()
      .default("draft"),
    confidence: real("confidence"),
    flagged: boolean("flagged").notNull().default(false),
    /** Why it was flagged, when not the parser (e.g. "new device" on the order page). */
    flagReason: text("flag_reason"),
    /** bot: chat ordering; page: the /order web page. */
    source: text("source", { enum: ["bot", "page"] }).notNull().default("bot"),
    /** Customer's note for this order (order page). */
    note: text("note"),
    /** Delivery address as given with this order (order page), so later edits don't change past deliveries. */
    address: text("address"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [unique("orders_menu_customer").on(t.menuId, t.customerPhone)],
);

/**
 * Browsers that ordered on the /order page. The cookie holds a random token;
 * only its sha256 is stored. Untrusted: the phone was typed on a new device for
 * a number we already knew, so its orders are flagged until the owner trusts it.
 */
export const customerDevices = pgTable(
  "customer_devices",
  {
    id: serial("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    customerPhone: text("customer_phone")
      .notNull()
      .references(() => customers.phone),
    trusted: boolean("trusted").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("customer_devices_phone").on(t.customerPhone)],
);


export type Customer = typeof customers.$inferSelect;
export type Menu = typeof menus.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type CustomerDevice = typeof customerDevices.$inferSelect;
export type Payment = typeof payments.$inferSelect;
