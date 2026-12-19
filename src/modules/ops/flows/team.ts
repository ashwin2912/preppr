import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { normalizePhone, waLink } from "../../../core/lib/phone";
import { sendLongText, sendText } from "../../../core/wa/send";
import { InboundMessageSchema, type Incoming } from "../../../core/wa/types";
import type { Ctx } from "../ctx";
import { shifts, teamMembers, type Member } from "../schema";
import { logEvent } from "./events";

export type Role = "owner" | "manager" | "staff";
export type Person = { role: Role; member: Member | null };

export const isManager = (p: Person) => p.role !== "staff";

/** Who this phone is, or null for strangers and removed people. Owners (settings) win over their team row. */
export async function personOf(ctx: Ctx, phone: string): Promise<Person | null> {
  const [m] = await ctx.db
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.phone, phone), eq(teamMembers.status, "active")));
  if (ctx.cfg.ops.owners.includes(phone)) return { role: "owner", member: m ?? null };
  return m ? { role: m.role, member: m } : null;
}

export const activeMembers = (ctx: Ctx): Promise<Member[]> =>
  ctx.db.select().from(teamMembers).where(eq(teamMembers.status, "active")).orderBy(asc(teamMembers.name));

const nameKey = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The full name, or a first name only one person has. "many" = ask which one. */
export function findMember(typed: string, team: Member[]): Member | "many" | null {
  const key = nameKey(typed);
  const exact = team.find((m) => m.nameKey === key);
  if (exact) return exact;
  const first = team.filter((m) => m.nameKey.split(" ")[0] === key);
  return first.length > 1 ? "many" : (first[0] ?? null);
}

const inviteLink = (ctx: Ctx) => waLink(`+${ctx.cfg.botNumber}`, "JOIN");
export const inviteText = (ctx: Ctx) => `Forward this to them. They tap it and press Send, then they get their shifts here:\n${inviteLink(ctx)}`;

const ROLE = { owner: "owner", manager: "manager", staff: "staff" } as const;

export async function cmdTeam(ctx: Ctx, phone: string) {
  const team = await activeMembers(ctx);
  if (!team.length) return sendText(ctx, phone, "No one on the team yet. Share a contact with me (📎 → Contact), or send:\n*TEAM ADD +12015551234 Ravi*");
  const lines = team.map((m) => {
    const role = ctx.cfg.ops.owners.includes(m.phone) ? ROLE.owner : ROLE[m.role];
    const state = m.stoppedAt ? " · 🔕 messages off" : m.joinedAt ? "" : " · hasn't joined yet";
    return `• ${m.name} (${role}) ${m.phone}${state}`;
  });
  await sendLongText(ctx, phone, `*Team at ${ctx.cfg.businessName}*\n${lines.join("\n")}${team.some((m) => !m.joinedAt) ? "\n\nSend *TEAM INVITE* for the join link." : ""}`);
}

type Added = { ok: true; member: Member; isNew: boolean } | { ok: false; why: string };

async function addMember(ctx: Ctx, by: Person, byPhone: string, rawPhone: string, rawName: string, role: "manager" | "staff" | null, msgId: string): Promise<Added> {
  const phone = normalizePhone(rawPhone);
  const name = rawName.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!phone || phone === `+${ctx.cfg.botNumber}`) return { ok: false, why: `${rawPhone || "That contact"}: not a usable phone number` };
  if (!/\p{L}/u.test(name)) return { ok: false, why: `${phone}: needs a name` };
  const [old] = await ctx.db.select().from(teamMembers).where(eq(teamMembers.phone, phone));
  const active = old?.status === "active" ? old : null;
  const wanted = role ?? active?.role ?? "staff";
  if (by.role !== "owner" && (wanted === "manager" || active?.role === "manager")) return { ok: false, why: `${name}: only the owner can add or change managers` };
  const clash = (await activeMembers(ctx)).find((m) => m.nameKey === nameKey(name) && m.phone !== phone);
  if (clash) return { ok: false, why: `There's already a ${clash.name} on the team (${clash.phone}). Add a last name or initial` };
  const now = ctx.now();
  const values = { name, nameKey: nameKey(name), role: wanted, status: "active" as const, updatedAt: now };
  const [member] = await ctx.db
    .insert(teamMembers)
    .values({ ...values, phone, createdAt: now })
    // Someone who comes back has to write to us again before we message them.
    .onConflictDoUpdate({ target: teamMembers.phone, set: active ? values : { ...values, joinedAt: null, stoppedAt: null } })
    .returning();
  await logEvent(ctx, byPhone, "team.added", `member:${member!.id}`, { role: wanted }, msgId);
  return { ok: true, member: member!, isNew: !active };
}

/** TEAM ADD +12015551234 Ravi [manager] */
export async function cmdTeamAdd(ctx: Ctx, by: Person, phone: string, arg: string, msgId: string) {
  const m = arg.match(/^(\+?[\d\s().-]{7,}\d)\s+(.+)$/);
  if (!m) return sendText(ctx, phone, "Send the number, then the name:\n*TEAM ADD +12015551234 Ravi*\nAdd the word *manager* at the end for a manager.");
  const role = m[2]!.match(/^(.*\S)\s+\(?(manager|staff)\)?$/i);
  const r = await addMember(ctx, by, phone, m[1]!, role ? role[1]! : m[2]!, role ? (role[2]!.toLowerCase() as "manager" | "staff") : null, msgId);
  if (!r.ok) return sendText(ctx, phone, `⚠️ ${r.why}.`);
  const label = `${r.member.name} (${r.member.role})`;
  if (r.member.joinedAt) return sendText(ctx, phone, `✅ Updated ${label}.`);
  await sendText(ctx, phone, `✅ Added ${label}.\n\n${inviteText(ctx)}`);
}

/** Contact cards shared in the chat: everyone on them joins as staff. */
export async function addContacts(ctx: Ctx, by: Person, msg: Incoming) {
  const parsed = InboundMessageSchema.safeParse(msg.raw);
  const added: string[] = [];
  const problems: string[] = [];
  for (const c of parsed.success ? (parsed.data.contacts ?? []) : []) {
    const name = c.name?.formatted_name ?? [c.name?.first_name, c.name?.last_name].filter(Boolean).join(" ");
    const p = c.phones?.find((x) => x.wa_id) ?? c.phones?.[0];
    const r = await addMember(ctx, by, msg.phone, p?.wa_id ?? p?.phone ?? "", name, null, msg.id);
    if (r.ok) added.push(r.member.name);
    else problems.push(`⚠️ ${r.why}.`);
  }
  if (!added.length && !problems.length) problems.push("I couldn't read those contacts.");
  await sendLongText(ctx, msg.phone, [...(added.length ? [`✅ On the team: ${added.join(", ")}.`] : []), ...problems, ...(added.length ? ["", inviteText(ctx)] : [])].join("\n"));
}

export async function cmdTeamRemove(ctx: Ctx, by: Person, phone: string, arg: string, msgId: string) {
  const found = findMember(arg, await activeMembers(ctx));
  if (found === "many") return sendText(ctx, phone, `More than one person is called ${arg}. Use the full name from *TEAM*.`);
  if (!found) return sendText(ctx, phone, `No one called "${arg.slice(0, 40)}" on the team. Send *TEAM* to see the names.`);
  if (found.role === "manager" && by.role !== "owner") return sendText(ctx, phone, "Only the owner can remove managers.");
  const now = ctx.now();
  // Shifts first: a retry after a crash still finds the person active and finishes the job.
  const freed = await ctx.db
    .update(shifts)
    .set({ status: "declined", updatedAt: now })
    .where(and(eq(shifts.memberId, found.id), gt(shifts.startAt, now), inArray(shifts.status, ["offered", "accepted"])))
    .returning({ id: shifts.id });
  await ctx.db.update(teamMembers).set({ status: "removed", updatedAt: now }).where(eq(teamMembers.id, found.id));
  await logEvent(ctx, phone, "team.removed", `member:${found.id}`, { freed: freed.map((s) => s.id) }, msgId);
  const cover = freed.length ? `\n${freed.length} upcoming shift${freed.length === 1 ? "" : "s"} now need${freed.length === 1 ? "s" : ""} cover. Offer to the team with ${freed.map((s) => `*SHIFT COVER ${s.id}*`).join(", ")}.` : "";
  await sendText(ctx, phone, `Removed ${found.name} from the team.${cover}`);
}

/** First message from someone who was added: from now on they can be messaged. Returns the fresh row. */
export async function markJoined(ctx: Ctx, m: Member, msgId: string): Promise<boolean> {
  const rows = await ctx.db
    .update(teamMembers)
    .set({ joinedAt: ctx.now(), updatedAt: ctx.now() })
    .where(and(eq(teamMembers.id, m.id), isNull(teamMembers.joinedAt)))
    .returning({ id: teamMembers.id });
  if (rows.length) await logEvent(ctx, m.phone, "team.joined", `member:${m.id}`, {}, msgId);
  return rows.length > 0;
}

/** STOP / START from a team member. */
export async function setStopped(ctx: Ctx, m: Member, stopped: boolean, msgId: string) {
  await ctx.db.update(teamMembers).set({ stoppedAt: stopped ? ctx.now() : null, updatedAt: ctx.now() }).where(eq(teamMembers.id, m.id));
  await logEvent(ctx, m.phone, stopped ? "team.stopped" : "team.started", `member:${m.id}`, {}, msgId);
}
