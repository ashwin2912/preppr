import { and, eq } from "drizzle-orm";
import { notifyOps, sendOrTemplate, type SendResult } from "../../../core/wa/send";
import type { Outbound } from "../../../core/wa/types";
import type { Ctx } from "../ctx";
import { formatShift } from "../domain/shifts";
import { teamMembers, type Member, type Shift } from "../schema";
import { opsTemplate } from "../templates";

/** Why someone didn't get a message, or that they did. */
export type Reach = SendResult | "not_joined" | "stopped";
export const reached = (r: Reach) => r === "sent" || r === "template";

type Button = { id: string; title: string };
const note = (ctx: Ctx, to: string, body: string, buttons: Button[]): Exclude<Outbound, { kind: "template" }> => (buttons.length ? { kind: "buttons", to, body, buttons } : { kind: "text", to, body });

async function toMember(ctx: Ctx, m: Member, body: string, buttons: Button[], template: Parameters<typeof sendOrTemplate>[2], key: string): Promise<Reach> {
  if (!m.joinedAt) return "not_joined";
  if (m.stoppedAt) return "stopped";
  return sendOrTemplate(ctx, note(ctx, m.phone, body, buttons), template, key);
}

/** "Can you work this?" with Accept / Can't work. One per shift and person. */
export function sendOffer(ctx: Ctx, m: Member, s: Shift): Promise<Reach> {
  const when = formatShift(s, ctx.cfg.tz);
  const body = `Hi ${m.name}, you're down for a shift at ${ctx.cfg.businessName}:\n*${when}*\nCan you work it?`;
  const ids = [`ops_yes:${s.id}`, `ops_no:${s.id}`];
  return toMember(ctx, m, body, [{ id: ids[0]!, title: "Accept" }, { id: ids[1]!, title: "Can't work" }], opsTemplate(ctx, m.phone, "shift_offer", [m.name, ctx.cfg.businessName, when], ids, body), `ops_offer:${s.id}:${m.id}`);
}

export function sendReminder(ctx: Ctx, m: Member, s: Shift): Promise<Reach> {
  const when = formatShift(s, ctx.cfg.tz);
  const body = `⏰ Reminder, ${m.name}: your shift at ${ctx.cfg.businessName} is\n*${when}*`;
  const ids = [`ops_yes:${s.id}`, `ops_no:${s.id}`];
  return toMember(ctx, m, body, [{ id: ids[0]!, title: "I'll be there" }, { id: ids[1]!, title: "Can't work" }], opsTemplate(ctx, m.phone, "shift_reminder", [m.name, ctx.cfg.businessName, when], ids, body), `ops_remind:${s.id}:${m.id}`);
}

/** A one-line notice to one person ("your shift was cancelled"). `line` has no line breaks, so the template can carry it. */
export function sendUpdate(ctx: Ctx, m: Member, line: string, key: string): Promise<Reach> {
  return toMember(ctx, m, line, [], opsTemplate(ctx, m.phone, "shift_update", [ctx.cfg.businessName, line], [], line), key);
}

/** The shift is up for grabs. */
export function sendCover(ctx: Ctx, m: Member, s: Shift, cause: string): Promise<Reach> {
  const when = formatShift(s, ctx.cfg.tz);
  const body = `A shift needs cover at ${ctx.cfg.businessName}:\n*${when}*\nFirst to tap gets it.`;
  const take = `ops_take:${s.id}`;
  return toMember(ctx, m, body, [{ id: take, title: "I'll take it" }], opsTemplate(ctx, m.phone, "shift_cover", [m.name, ctx.cfg.businessName, when], [take], body), `ops_cover:${cause}:${m.id}`);
}

/**
 * Tell the owners and managers. If none of them can be reached the operator
 * hears about it: "Ravi can't work tonight" must not disappear.
 */
export async function notifyManagers(ctx: Ctx, line: string, buttons: Button[], cause: string, except?: string): Promise<void> {
  const managers = await ctx.db
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.status, "active"), eq(teamMembers.role, "manager")));
  // Owners are in the settings and write to the bot themselves, so they count as joined.
  const phones = new Set([...ctx.cfg.ops.owners, ...managers.filter((m) => m.joinedAt && !m.stoppedAt).map((m) => m.phone)]);
  let told = !!except && phones.has(except);
  phones.delete(except ?? "");
  for (const to of phones) {
    const r = await sendOrTemplate(ctx, note(ctx, to, line, buttons), opsTemplate(ctx, to, "shift_update", [ctx.cfg.businessName, line], [], line), `ops_mgr:${cause}:${to}`);
    if (reached(r)) told = true;
  }
  if (!told) await notifyOps(ctx, "ops_managers_unreachable", "A shift notice reached no manager: every 24 h window is closed and OPS_TEMPLATES is off.", { cause });
}
