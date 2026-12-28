import { index, integer, pgTable, text, timestamp, serial } from "drizzle-orm/pg-core";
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
    /** The person's number in a direct chat, else `group:<id>`. Replies go here. */
    chat: text("chat").notNull(),
    kind: text("kind", { enum: ["message", "command"] }).notNull(),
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
