import { and, asc, eq, gt, gte, inArray, isNull, lt, ne } from "drizzle-orm";
import { kvGet, kvSet } from "../../../core/db/kv";
import { log } from "../../../core/lib/log";
import { addDays, localDate, zonedInstant } from "../../../core/lib/time";
import { send, sendLongText, sendText } from "../../../core/wa/send";
import type { Ctx } from "../ctx";
import { parseShiftLine } from "../domain/parseShift";
import { formatSchedule, formatShift, overlaps, reminderAt } from "../domain/shifts";
import { shifts, teamMembers, type Member, type Shift } from "../schema";
import { logEvent } from "./events";
import { notifyManagers, reached, sendCover, sendOffer, sendUpdate, type Reach } from "./notify";
import { activeMembers, findMember, inviteText } from "./team";

export const SHIFT_EXAMPLES = `*Ravi Fri 5-11*
*Priya Mon-Fri 9am-5pm*
*Ravi Dec 18 17:00-23:00*`;

type DraftLine = { memberId: number; startAt: string; endAt: string };
type Draft = { lines: DraftLine[]; sent: boolean };
const draftKey = (msgId: string) => `ops_draft:${msgId}`;

/** Shifts this person still has to work. (Two managers confirming at the same moment could still double-book; both shifts show in SHIFTS.) */
async function busy(ctx: Ctx, memberId: number, from: Date): Promise<Shift[]> {
  return ctx.db
    .select()
    .from(shifts)
    .where(and(eq(shifts.memberId, memberId), gt(shifts.endAt, from), inArray(shifts.status, ["offered", "accepted"])));
}

const shiftAndMember = async (ctx: Ctx, id: number) => {
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) return null;
  const [row] = await ctx.db.select({ shift: shifts, member: teamMembers }).from(shifts).innerJoin(teamMembers, eq(shifts.memberId, teamMembers.id)).where(eq(shifts.id, id));
  return row ?? null;
};

/** True when every line reads as a shift for someone on the team (used to pick this module for a shared phone). */
export async function isShiftText(ctx: Ctx, text: string): Promise<boolean> {
  const lines = text.split("\n").filter((l) => l.trim());
  const parsed = lines.map((l) => parseShiftLine(l, ctx.now(), ctx.cfg.tz));
  if (!lines.length || parsed.some((p) => !p)) return false;
  const team = await activeMembers(ctx);
  return parsed.every((p) => findMember(p!.who, team) !== null);
}

/**
 * "Ravi Fri 5-11", one per line → a preview with Send / Discard. Nothing is
 * saved or sent before the tap, and one bad line stops the whole message, so
 * half a rota never goes out. False when no line is a shift.
 */
export async function draftShifts(ctx: Ctx, phone: string, text: string, msgId: string): Promise<boolean> {
  const lines = text.split("\n").filter((l) => l.trim());
  const parsed = lines.map((l) => parseShiftLine(l, ctx.now(), ctx.cfg.tz));
  if (!parsed.some(Boolean)) return false;
  const team = await activeMembers(ctx);
  const problems: string[] = [];
  const out: { member: Member; startAt: Date; endAt: Date }[] = [];
  for (const [i, p] of parsed.entries()) {
    const quoted = `"${lines[i]!.trim().slice(0, 60)}"`;
    if (!p) {
      problems.push(`${quoted}: I need a name, a day and times`);
      continue;
    }
    const member = findMember(p.who, team);
    if (member === "many") problems.push(`${quoted}: more than one ${p.who}, use the full name`);
    else if (p.error) problems.push(`${quoted}: ${p.error}`);
    else if (!member) problems.push(`${quoted}: no one called ${p.who} on the team. Add them with *TEAM ADD +12015551234 ${p.who}*`);
    else {
      const taken = await busy(ctx, member.id, ctx.now());
      for (const s of p.slots) {
        const clash = taken.find((t) => overlaps(t, s));
        if (clash) problems.push(`${quoted}: ${member.name} already has #${clash.id}, ${formatShift(clash, ctx.cfg.tz)}`);
        else if (out.some((o) => o.member.id === member.id && overlaps(o, s))) problems.push(`${quoted}: overlaps another line for ${member.name}`);
        else out.push({ member, ...s });
      }
    }
  }
  if (problems.length) {
    await sendLongText(ctx, phone, `Nothing sent yet. Please fix and send it again:\n${problems.map((p) => `• ${p}`).join("\n")}`);
    return true;
  }
  const draft: Draft = { lines: out.map((o) => ({ memberId: o.member.id, startAt: o.startAt.toISOString(), endAt: o.endAt.toISOString() })), sent: false };
  await kvSet(ctx.db, draftKey(msgId), draft, ctx.now());
  const list = out.map((o) => `• ${o.member.name}: ${formatShift(o, ctx.cfg.tz)}`).join("\n");
  const ask = `Send ${out.length === 1 ? "this shift" : `these ${out.length} shifts`} to the team?`;
  // Button messages are cut at 1024 characters: a long list goes first, on its own.
  const long = list.length > 900;
  if (long) await sendLongText(ctx, phone, list);
  await send(ctx, {
    kind: "buttons",
    to: phone,
    body: long ? ask : `${list}\n\n${ask}`,
    buttons: [
      { id: `ops_send:${msgId}`, title: "Send" },
      { id: `ops_drop:${msgId}`, title: "Discard" },
    ],
  });
  return true;
}

export async function discardDraft(ctx: Ctx, phone: string, id: string) {
  const d = await kvGet<Draft>(ctx.db, draftKey(id));
  if (d?.sent) return sendText(ctx, phone, "Those shifts were already sent. Use *SHIFT CANCEL <number>* to cancel one.");
  if (d) await kvSet(ctx.db, draftKey(id), { lines: [], sent: false } satisfies Draft, ctx.now());
  await sendText(ctx, phone, "Discarded. Nothing was sent.");
}

/** Queue the offer and note that it went out. Inside the reminder period the offer is the reminder. */
async function offer(ctx: Ctx, member: Member, s: Shift): Promise<Reach> {
  const r = await sendOffer(ctx, member, s);
  if (reached(r)) {
    const now = ctx.now();
    const soon = reminderAt(s.startAt, ctx.cfg.ops.remindHours, ctx.cfg.tz) <= now;
    await ctx.db
      .update(shifts)
      .set({ offeredAt: now, ...(soon ? { remindedAt: now } : {}) })
      .where(eq(shifts.id, s.id));
  }
  return r;
}

/** Send tapped: save the shifts and offer each one. Safe to run twice. */
export async function publishDraft(ctx: Ctx, phone: string, id: string, msgId: string) {
  const d = await kvGet<Draft>(ctx.db, draftKey(id));
  if (d?.sent) return sendText(ctx, phone, "Already sent ✅ Send *SHIFTS* to see answers.");
  if (!d?.lines.length) return sendText(ctx, phone, "That draft was discarded. Send the shifts again.");
  const team = new Map((await activeMembers(ctx)).map((m) => [m.id, m]));
  const skipped: string[] = [];
  const told = new Set<string>();
  const unreached = new Map<string, Reach>();
  for (const [line, l] of d.lines.entries()) {
    const slot = { startAt: new Date(l.startAt), endAt: new Date(l.endAt) };
    const member = team.get(l.memberId);
    const when = formatShift(slot, ctx.cfg.tz);
    if (!member) {
      skipped.push(`${when}: no longer on the team`);
      continue;
    }
    const mine = (s: Shift) => s.batch === id && s.line === line;
    if (slot.startAt <= ctx.now()) skipped.push(`${member.name}, ${when}: already started`);
    else if ((await busy(ctx, member.id, ctx.now())).some((s) => !mine(s) && overlaps(s, slot))) skipped.push(`${member.name}, ${when}: now overlaps another shift`);
    else {
      const now = ctx.now();
      await ctx.db.insert(shifts).values({ memberId: member.id, ...slot, batch: id, line, createdBy: phone, createdAt: now, updatedAt: now }).onConflictDoNothing();
      const [s] = await ctx.db.select().from(shifts).where(and(eq(shifts.batch, id), eq(shifts.line, line)));
      await logEvent(ctx, phone, "shift.created", `shift:${s!.id}`, { memberId: member.id, startAt: l.startAt, endAt: l.endAt }, id);
      const r = await offer(ctx, member, s!);
      if (reached(r)) told.add(member.name);
      else unreached.set(member.name, r);
    }
  }
  const out: string[] = [];
  if (told.size) out.push(`✅ Sent to ${[...told].join(", ")}. I'll tell you if someone can't work. *SHIFTS* shows answers.`);
  const names = (why: Reach) => [...unreached].filter(([, r]) => r === why).map(([n]) => n).join(", ");
  if (names("not_joined")) out.push(`⚠️ Saved, but not sent to ${names("not_joined")}: they haven't joined yet. ${inviteText(ctx)}`);
  if (names("stopped")) out.push(`⚠️ Saved, but ${names("stopped")} turned messages off. Tell them yourself.`);
  if (names("blocked")) out.push(`⚠️ Saved, but WhatsApp won't let me message ${names("blocked")} until they write to me again. Ask them to send *SHIFTS* to this number.`);
  if (skipped.length) out.push(`Not added:\n${skipped.map((s) => `• ${s}`).join("\n")}`);
  await sendLongText(ctx, phone, out.join("\n\n"));
  await kvSet(ctx.db, draftKey(id), { ...d, sent: true } satisfies Draft, ctx.now());
  log.info("shifts published", { msgId, n: d.lines.length - skipped.length });
}

/** Offers that couldn't go out (not joined, window closed) follow the person's next message. Returns how many were sent. */
export async function flushOffers(ctx: Ctx, member: Member): Promise<number> {
  const waiting = await ctx.db
    .select()
    .from(shifts)
    .where(and(eq(shifts.memberId, member.id), eq(shifts.status, "offered"), isNull(shifts.offeredAt), gt(shifts.startAt, ctx.now())))
    .orderBy(asc(shifts.startAt));
  let n = 0;
  for (const s of waiting) if (reached(await offer(ctx, member, s))) n++;
  return n;
}

const DAYS_SHOWN = 7;

/** SHIFTS [today|tomorrow]: everyone's for managers, else only your own. */
export async function cmdShifts(ctx: Ctx, phone: string, member: Member | null, all: boolean, arg = "") {
  const { tz } = ctx.cfg;
  const today = localDate(ctx.now(), tz);
  const word = arg.trim().toLowerCase();
  const from = word === "tomorrow" ? addDays(today, 1) : today;
  const days = word === "today" || word === "tomorrow" ? 1 : DAYS_SHOWN;
  const rows = await ctx.db
    .select({ shift: shifts, member: teamMembers })
    .from(shifts)
    .innerJoin(teamMembers, eq(shifts.memberId, teamMembers.id))
    .where(
      and(
        gte(shifts.startAt, zonedInstant(from, "00:00", tz)),
        lt(shifts.startAt, zonedInstant(addDays(from, days), "00:00", tz)),
        ne(shifts.status, "cancelled"),
        ...(all ? [] : [eq(shifts.memberId, member?.id ?? -1), inArray(shifts.status, ["offered", "accepted"])]),
      ),
    )
    .orderBy(asc(shifts.startAt), asc(shifts.id));
  const span = days === 1 ? word : `in the next ${DAYS_SHOWN} days`;
  if (!rows.length) return sendText(ctx, phone, all ? `No shifts ${span}. Add one like this:\n${SHIFT_EXAMPLES}` : `You have no shifts ${span}.`);
  await sendLongText(ctx, phone, `${formatSchedule(rows, tz, all)}${all ? "" : "\n\nCan't make one? Send *CAN'T 12* with its number."}`);
}

/** Accept / I'll be there. */
export async function acceptShift(ctx: Ctx, member: Member, id: number, msgId: string) {
  const row = await shiftAndMember(ctx, id);
  if (!row || row.shift.memberId !== member.id) return sendText(ctx, member.phone, "That shift isn't yours any more. Send *SHIFTS* to see yours.");
  const when = formatShift(row.shift, ctx.cfg.tz);
  if (row.shift.status === "cancelled") return sendText(ctx, member.phone, `That shift (${when}) was cancelled.`);
  if (row.shift.startAt <= ctx.now()) return sendText(ctx, member.phone, "That shift has already started. Please talk to your manager.");
  const gaveUp = row.shift.status === "declined" || row.shift.status === "open";
  if (gaveUp && (await busy(ctx, member.id, ctx.now())).some((s) => overlaps(s, row.shift))) return sendText(ctx, member.phone, `You have another shift then now, so I can't give you ${when} back.`);
  const [s] = await ctx.db
    .update(shifts)
    .set({ status: "accepted", updatedAt: ctx.now() })
    .where(and(eq(shifts.id, id), eq(shifts.memberId, member.id), ne(shifts.status, "cancelled")))
    .returning();
  if (!s) return sendText(ctx, member.phone, "That shift isn't yours any more. Send *SHIFTS* to see yours.");
  await logEvent(ctx, member.phone, "shift.accepted", `shift:${id}`, { memberId: member.id }, msgId);
  // They had said no: the manager may be looking for cover.
  if (gaveUp) await notifyManagers(ctx, `${member.name} can work ${when} after all`, [], `${msgId}:back`);
  await sendText(ctx, member.phone, `👍 You're on: ${when}.`);
}

/** Can't work: before the start, whether or not they had accepted. Managers get a button to offer it around. */
export async function declineShift(ctx: Ctx, member: Member, id: number, msgId: string) {
  const row = await shiftAndMember(ctx, id);
  if (!row || row.shift.memberId !== member.id) return sendText(ctx, member.phone, "That shift isn't yours. Send *SHIFTS* to see yours.");
  const when = formatShift(row.shift, ctx.cfg.tz);
  if (row.shift.status === "cancelled") return sendText(ctx, member.phone, `That shift (${when}) was already cancelled.`);
  if (row.shift.startAt <= ctx.now()) return sendText(ctx, member.phone, "That shift has already started. Please call your manager.");
  if (row.shift.status !== "open") await ctx.db.update(shifts).set({ status: "declined", updatedAt: ctx.now() }).where(and(eq(shifts.id, id), eq(shifts.memberId, member.id), inArray(shifts.status, ["offered", "accepted"])));
  await logEvent(ctx, member.phone, "shift.declined", `shift:${id}`, { memberId: member.id }, msgId);
  await notifyManagers(ctx, `❌ ${member.name} can't work ${when} (#${id})`, [{ id: `ops_cover:${id}`, title: "Offer to team" }], `${msgId}:declined`);
  await sendText(ctx, member.phone, `OK, I've told your manager you can't work ${when}.`);
}

/** Offer a shift that needs cover to everyone else who is free then. */
export async function coverShift(ctx: Ctx, phone: string, id: number, msgId: string) {
  const row = await shiftAndMember(ctx, id);
  if (!row) return sendText(ctx, phone, "No shift with that number. Send *SHIFTS* to see them.");
  const when = formatShift(row.shift, ctx.cfg.tz);
  if (row.shift.startAt <= ctx.now()) return sendText(ctx, phone, "That shift has already started.");
  if (row.shift.status !== "declined" && row.shift.status !== "open") return sendText(ctx, phone, `#${id} (${when}) doesn't need cover: ${row.shift.status === "cancelled" ? "it was cancelled" : `${row.member.name} has it`}.`);
  await ctx.db.update(shifts).set({ status: "open", updatedAt: ctx.now() }).where(and(eq(shifts.id, id), eq(shifts.status, "declined")));
  await logEvent(ctx, phone, "shift.cover_asked", `shift:${id}`, {}, msgId);
  const asked: string[] = [];
  for (const m of await activeMembers(ctx)) {
    if (m.id === row.shift.memberId || (await busy(ctx, m.id, ctx.now())).some((s) => overlaps(s, row.shift))) continue;
    if (reached(await sendCover(ctx, m, row.shift, msgId))) asked.push(m.name);
  }
  await sendText(ctx, phone, asked.length ? `📣 Offered ${when} to ${asked.join(", ")}. First to tap gets it, and I'll tell you.` : `No one else is free and reachable for ${when}. You'll need to call someone.`);
}

/** "I'll take it": the first tap wins. */
export async function takeShift(ctx: Ctx, member: Member, id: number, msgId: string) {
  const row = await shiftAndMember(ctx, id);
  if (!row) return sendText(ctx, member.phone, "That shift no longer exists.");
  const { shift } = row;
  const when = formatShift(shift, ctx.cfg.tz);
  const now = ctx.now();
  if (shift.startAt <= now) return sendText(ctx, member.phone, "That shift has already started.");
  const mine = (s: Shift) => s.memberId === member.id && s.status === "accepted";
  if (!mine(shift)) {
    if ((await busy(ctx, member.id, now)).some((s) => overlaps(s, shift))) return sendText(ctx, member.phone, `You already have a shift then, so I can't give you ${when}.`);
    const soon = reminderAt(shift.startAt, ctx.cfg.ops.remindHours, ctx.cfg.tz) <= now;
    const won = await ctx.db
      .update(shifts)
      .set({ memberId: member.id, status: "accepted", offeredAt: now, remindedAt: soon ? now : null, updatedAt: now })
      .where(and(eq(shifts.id, id), eq(shifts.status, "open")))
      .returning({ id: shifts.id });
    if (!won.length) return sendText(ctx, member.phone, `Thanks, but ${when} is already covered.`);
  }
  await logEvent(ctx, member.phone, "shift.taken", `shift:${id}`, { memberId: member.id, from: shift.memberId }, msgId);
  await notifyManagers(ctx, `✅ ${member.name} is covering ${when} (#${id})`, [], `${msgId}:taken`);
  await sendText(ctx, member.phone, `👍 It's yours: ${when}.`);
}

/** SHIFT CANCEL 12 */
export async function cancelShift(ctx: Ctx, phone: string, id: number, msgId: string) {
  const row = await shiftAndMember(ctx, id);
  if (!row) return sendText(ctx, phone, "Which shift? Send *SHIFTS* for the numbers, then e.g. *SHIFT CANCEL 12*.");
  const when = formatShift(row.shift, ctx.cfg.tz);
  if (row.shift.startAt <= ctx.now()) return sendText(ctx, phone, "That shift has already started.");
  // Their answer decides who hears about it; on a retry the row is already cancelled, so tell them anyway (same key).
  const had = row.shift.offeredAt !== null && (row.shift.status === "offered" || row.shift.status === "accepted" || row.shift.status === "cancelled");
  await ctx.db.update(shifts).set({ status: "cancelled", updatedAt: ctx.now() }).where(eq(shifts.id, id));
  await logEvent(ctx, phone, "shift.cancelled", `shift:${id}`, { memberId: row.member.id }, msgId);
  let tail = "";
  if (had) {
    const r = await sendUpdate(ctx, row.member, `Your shift on ${when} is cancelled`, `ops_cancel:${id}:${row.member.id}`);
    tail = reached(r) ? ` I've told ${row.member.name}.` : ` ⚠️ I couldn't message ${row.member.name}, please tell them yourself.`;
  }
  await sendText(ctx, phone, `Cancelled #${id}: ${row.member.name}, ${when}.${tail}`);
}
