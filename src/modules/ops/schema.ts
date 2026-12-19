import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, serial, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";

/** Team tables: who works here, their shifts, and a log of what was done. */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const teamMembers = pgTable(
  "team_members",
  {
    id: serial("id").primaryKey(),
    phone: text("phone").notNull().unique(),
    name: text("name").notNull(),
    /** Lowercased, single-spaced name: one active person per name, so "Ravi Fri 5-11" is never a guess. */
    nameKey: text("name_key").notNull(),
    /** Owners come from OPS_OWNER_NUMBERS, not from here. */
    role: text("role", { enum: ["manager", "staff"] }).notNull().default("staff"),
    status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
    /** First message from them since they were added. Nothing is sent before it (WhatsApp opt-in). */
    joinedAt: ts("joined_at"),
    /** They sent STOP; cleared by START. */
    stoppedAt: ts("stopped_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("team_members_active_name").on(t.nameKey).where(sql`${t.status} = 'active'`)],
);

export const shifts = pgTable(
  "shifts",
  {
    id: serial("id").primaryKey(),
    /** Who it's assigned to. While `declined` or `open`: the last person who had it. */
    memberId: integer("member_id")
      .notNull()
      .references(() => teamMembers.id),
    startAt: ts("start_at").notNull(),
    endAt: ts("end_at").notNull(),
    /** offered: waiting for their answer · declined: needs cover · open: offered to the rest of the team. */
    status: text("status", { enum: ["offered", "accepted", "declined", "open", "cancelled"] }).notNull().default("offered"),
    /** The draft (manager's message id) and line it came from: a retried confirm can't add it twice. */
    batch: text("batch").notNull(),
    line: integer("line").notNull(),
    createdBy: text("created_by").notNull(),
    /** The offer was queued. Null = it couldn't be yet (not joined, window closed); goes out on their next message. */
    offeredAt: ts("offered_at"),
    remindedAt: ts("reminded_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [unique("shifts_batch_line").on(t.batch, t.line), index("shifts_start").on(t.startAt), index("shifts_member_start").on(t.memberId, t.startAt)],
);

/** Append-only log: who did what. Never updated; reports and the later inventory/brain work read from it. */
export const opsEvents = pgTable(
  "ops_events",
  {
    id: serial("id").primaryKey(),
    dedupeKey: text("dedupe_key").notNull().unique(),
    /** Phone, or "system" for timed jobs. */
    actor: text("actor").notNull(),
    /** e.g. "shift.accepted", "team.added". */
    action: text("action").notNull(),
    /** e.g. "shift:12", "member:3". */
    subject: text("subject").notNull(),
    data: jsonb("data_json").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    at: ts("at").notNull(),
  },
  (t) => [index("ops_events_subject").on(t.subject), index("ops_events_at").on(t.at)],
);

export type Member = typeof teamMembers.$inferSelect;
export type Shift = typeof shifts.$inferSelect;
