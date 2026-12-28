import { sql } from "drizzle-orm";
import { index, integer, pgTable, serial, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { queueColumns } from "../../core/db/schema";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * What the team said, on its way to the business brain: a queue, delivered in
 * order per chat. Raw text is kept here so a brain can be fed again.
 */
export const teamEvents = pgTable(
  "team_events",
  {
    id: serial("id").primaryKey(),
    /** The id the brain sees (`team_<wamid>`), the same on every retry. */
    eventId: text("event_id").notNull().unique(),
    /** The business it belongs to, as the brain knows it. */
    business: text("business").notNull().default(""),
    /** The person's number in a direct chat, else `group:<id>`. Replies go here. */
    chat: text("chat").notNull(),
    /** message: keep it · command: answer it · business_created / member_joined / member_left: the team changed. */
    kind: text("kind", { enum: ["message", "command", "business_created", "member_joined", "member_left"] }).notNull(),
    command: text("command", { enum: ["remember", "decision", "summary", "ask"] }),
    senderPhone: text("sender_phone"),
    senderUserId: text("sender_user_id"),
    senderName: text("sender_name"),
    /** guest: wrote in a team group but isn't on the team. */
    role: text("role", { enum: ["owner", "staff", "guest"] }).notNull(),
    waMessageId: text("wa_message_id").notNull(),
    type: text("type").notNull(),
    text: text("text").notNull(),
    /** When WhatsApp received it. */
    saidAt: ts("said_at").notNull(),
    ...queueColumns(),
    deliveredAt: ts("delivered_at"),
    latencyMs: integer("latency_ms"),
    replies: integer("replies"),
  },
  (t) => [index("team_events_status_next").on(t.status, t.nextAttemptAt), index("team_events_chat_created").on(t.chat, t.createdAt)],
);

/** Groups this number made (Groups API), from their webhooks. */
export const teamGroups = pgTable("team_groups", {
  groupId: text("group_id").primaryKey(),
  subject: text("subject").notNull(),
  inviteLink: text("invite_link"),
  status: text("status", { enum: ["active", "suspended", "deleted"] }).notNull().default("active"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export type TeamEventRow = typeof teamEvents.$inferSelect;
export type TeamGroup = typeof teamGroups.$inferSelect;

/**
 * Businesses that signed up by texting the number (TEAM_SIGNUP=1), when the
 * directory is kept here (TEAM_DIRECTORY=local). Another directory (the Vybd
 * app) would keep these instead.
 */
export const teamBusinesses = pgTable(
  "team_businesses",
  {
    /** `biz_<random>`: what the brain sees as `business`. */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Teammates text `JOIN <code>`. A reset replaces it, so old links stop working. */
    inviteCode: text("invite_code").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("team_businesses_invite").on(t.inviteCode), index("team_businesses_created_by").on(t.createdBy, t.createdAt)],
);

/** Who is on which business's team. One phone can be on several. */
export const teamPeople = pgTable(
  "team_people",
  {
    id: serial("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => teamBusinesses.id),
    phone: text("phone").notNull(),
    name: text("name"),
    role: text("role", { enum: ["owner", "staff"] }).notNull(),
    status: text("status", { enum: ["active", "removed", "left"] }).notNull().default("active"),
    joinedAt: ts("joined_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [unique("team_people_business_phone").on(t.businessId, t.phone), index("team_people_phone").on(t.phone).where(sql`${t.status} = 'active'`)],
);
