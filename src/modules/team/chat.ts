import { and, eq } from "drizzle-orm";
import { kvFirstTime, kvGet } from "../../core/db/kv";
import { tagIntent } from "../../core/inbound/state";
import { errFields, log } from "../../core/lib/log";
import { ownerPhones, type InboundInfo } from "../../core/module";
import { groupIdOf, makeWaGroups, type WaGroups } from "../../core/wa/groups";
import type { GroupField } from "../../core/wa/normalize";
import { isStaff, notifyOps, notifyOwners, sendText } from "../../core/wa/send";
import type { Incoming } from "../../core/wa/types";
import { handleSignupNumber } from "./signup";
import type { Command } from "./brain";
import type { Ctx, Deps } from "./ctx";
import { makeDirectory, type Business, type Directory, type Membership } from "./directory";
import { teamEvents, teamGroups } from "./schema";

const COMMANDS = new Set<Command>(["remember", "decision", "summary", "ask"]);

export const HELP = `*Team brain*
Everything you write here is kept for the team.

*/remember* the walk-in is serviced on the 1st of each month
*/decision* we stop the lunch special from January
*/summary* — what happened this week (or */summary today*)
*/ask* what did we agree about supplier payments?`;

const GROUP_HELP = `

*Groups* (owners)
*GROUP CREATE Kitchen team* — make a group; I send you the invite link
*GROUP LINK* — the invite links
*GROUP RESET Kitchen team* — new link; the old one stops working`;

export type Parsed = { command: Command; text: string } | { command: "help" } | null;

/** `/remember …`, `/decision …`, `/summary`, `/ask …`, `/help`. Strict: anything else is ordinary talk. */
export function parseCommand(text: string): Parsed {
  const m = text.trim().match(/^\/([a-z]+)\b[:\s]*([\s\S]*)$/i);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  if (word === "help") return { command: "help" };
  if (!COMMANDS.has(word as Command)) return null;
  if ((word === "remember" || word === "decision" || word === "ask") && !rest) return null;
  return { command: word as Command, text: rest };
}

/** "@vybd …" (or the bot's number, which is how a WhatsApp @mention arrives) anywhere in a group message. */
export function mentionText(ctx: Ctx, text: string): string | null {
  const names = [ctx.cfg.team.botName, ctx.cfg.botNumber].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(^|\\s)@(?:${names.join("|")})(?=$|[\\s,:;.!?])`, "iu");
  if (!re.test(text)) return null;
  // The mention and the comma or colon that follows it ("@vybd, prices?").
  return text.replace(new RegExp(`${re.source}[,:;]?`, "giu"), " ").replace(/\s+/g, " ").trim();
}

const isOwner = (ctx: Ctx, phone: string) => ownerPhones(ctx.cfg).includes(phone);

/** On the team: an operator, any module's staff (owners, ops team, store phones), or TEAM_NUMBERS. Never a customer. */
export const isMember = (ctx: Ctx, phone: string) => isStaff(ctx, phone);

async function roleOf(ctx: Ctx, phone: string): Promise<"owner" | "staff" | "guest"> {
  if (isOwner(ctx, phone)) return "owner";
  return (await isMember(ctx, phone)) ? "staff" : "guest";
}

export const directoryOf = (ctx: Ctx): Directory => makeDirectory(ctx.cfg.team.signup?.directory ?? "local", ctx.db, ctx.now);

/** The business someone picked with /switch, when they're on several. */
export const activeKey = (phone: string) => `team_active:${phone}`;

/** Of several memberships, the one picked with /switch, else the newest. */
export async function activeOf(ctx: Ctx, phone: string, all: Membership[]): Promise<Membership | null> {
  if (all.length <= 1) return all[0] ?? null;
  const picked = await kvGet<string>(ctx.db, activeKey(phone));
  return all.find((m) => m.business.id === picked) ?? all[0]!;
}

/** Which business's team this person is talking for, and as what. null = not on any team (a customer, a stranger). */
export async function whoIs(ctx: Ctx, phone: string): Promise<{ business: Business; role: "owner" | "staff" } | null> {
  if (ctx.cfg.team.signup) {
    const m = await activeOf(ctx, phone, await directoryOf(ctx).membershipsOf(phone));
    return m && { business: m.business, role: m.role };
  }
  if (!(await isMember(ctx, phone))) return null;
  return { business: { id: ctx.cfg.team.business, name: ctx.cfg.businessName }, role: isOwner(ctx, phone) ? "owner" : "staff" };
}

export type EventKind = "message" | "command" | "business_created" | "member_joined" | "member_left";
type Who = { business: string; role: "owner" | "staff" | "guest" };

/** Queue one event for the brain. Safe to call twice for the same message (retries). */
export async function queue(ctx: Ctx, msg: Incoming, chat: string, who: Who, profileName: string | null, kind: EventKind, command: Command | null, text: string) {
  const now = ctx.now();
  const ts = Number((msg.raw as { timestamp?: string } | null)?.timestamp);
  const saidAt = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : now;
  const userId = msg.phone.startsWith("user:") ? msg.phone.slice(5) : (((msg.raw as { from_user_id?: unknown } | null)?.from_user_id as string | undefined) ?? null);
  await ctx.db
    .insert(teamEvents)
    .values({
      eventId: kind === "message" ? `team_${msg.id}` : kind === "command" ? `team_${msg.id}:cmd` : `team_${msg.id}:${kind}`,
      business: who.business,
      chat,
      kind,
      command,
      senderPhone: msg.phone.startsWith("+") ? msg.phone : null,
      senderUserId: userId,
      senderName: profileName,
      role: who.role,
      waMessageId: msg.id,
      type: msg.type,
      text,
      saidAt,
      createdAt: now,
      nextAttemptAt: now,
    })
    .onConflictDoNothing();
  ctx.kick?.();
}

/** Every module sees this first: a teammate's ordinary one-to-one message is kept for the brain. */
export async function observe(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void> {
  if (ctx.cfg.team.log !== "all" || msg.replyId || !msg.text.trim()) return;
  if (parseCommand(msg.text) || (isOwner(ctx, msg.phone) && isGroupCommand(msg.text))) return;
  // Signup talk (a join code, a business name being typed) isn't the team's.
  if (ctx.cfg.team.signup && (joinCodeIn(msg.text) || (await kvGet(ctx.db, signupKey(msg.phone))))) return;
  const who = await whoIs(ctx, msg.phone);
  if (!who) return;
  await queue(ctx, msg, msg.phone, { business: who.business.id, role: who.role }, info.profileName, "message", null, msg.text);
}

/** `JOIN AB12CD`, as the invite link prefills it. */
export function joinCodeIn(text: string): string | null {
  const m = text.trim().match(/^join\s+([a-z0-9]{6})\b/i);
  return m ? m[1]!.toUpperCase() : null;
}
export const signupKey = (phone: string) => `team_signup:${phone}`;

const isGroupCommand = (text: string) => /^group\b/i.test(text.trim());

/** One-to-one messages this module answers, whoever else knows the sender: a command from a teammate. */
export async function takes(ctx: Ctx, msg: Incoming): Promise<boolean> {
  if (msg.replyId || !msg.text.trim()) return false;
  // A signup number: join codes and /commands are ours whoever else knows the phone; everyone else falls back to us.
  if (ctx.cfg.team.signup) return joinCodeIn(msg.text) !== null || (msg.text.trim().startsWith("/") && (await whoIs(ctx, msg.phone)) !== null);
  if (ctx.cfg.team.groups && isGroupCommand(msg.text) && isOwner(ctx, msg.phone)) return true;
  return parseCommand(msg.text) !== null && (await isMember(ctx, msg.phone));
}

export async function handle(ctx: Ctx, msg: Incoming, info: InboundInfo, groups: WaGroups = makeWaGroups(ctx.cfg)): Promise<void> {
  if (ctx.cfg.team.signup) return handleSignupNumber(ctx, msg, info);
  if (ctx.cfg.team.groups && isGroupCommand(msg.text) && isOwner(ctx, msg.phone)) return groupCommand(ctx, msg, groups);
  const p = parseCommand(msg.text);
  if (!p || !(await isMember(ctx, msg.phone))) return;
  await info.markRead();
  if (p.command === "help") {
    await tagIntent(ctx, msg.id, "team_help");
    await sendText(ctx, msg.phone, HELP + (ctx.cfg.team.groups && isOwner(ctx, msg.phone) ? GROUP_HELP : ""));
    return;
  }
  await tagIntent(ctx, msg.id, `team_${p.command}`);
  const who = (await whoIs(ctx, msg.phone))!;
  await queue(ctx, msg, msg.phone, { business: who.business.id, role: who.role }, info.profileName, "command", p.command, p.text);
}

/** A message in a group: kept for the brain; a command or an @mention is answered in the group. */
export async function handleGroup(ctx: Ctx, msg: Incoming & { chat: string }, info: InboundInfo): Promise<void> {
  if (!ctx.cfg.team.groups) return void (await tagIntent(ctx, msg.id, "group_off"));
  const groupId = groupIdOf(msg.chat)!;
  // This number is only ever in groups it made; one whose create webhook we missed is still ours.
  await ctx.db.insert(teamGroups).values({ groupId, subject: "(unnamed)", createdAt: ctx.now(), updatedAt: ctx.now() }).onConflictDoNothing();
  const [g] = await ctx.db.select().from(teamGroups).where(eq(teamGroups.groupId, groupId));
  if (g?.status !== "active") return void (await tagIntent(ctx, msg.id, "group_inactive"));
  if (!msg.text.trim()) return void (await tagIntent(ctx, msg.id, "group_no_text"));

  const p = parseCommand(msg.text);
  if (p?.command === "help") {
    await tagIntent(ctx, msg.id, "team_help");
    await sendText(ctx, msg.chat, HELP);
    return;
  }
  const asked = p ? null : mentionText(ctx, msg.text);
  // Groups run on one-business numbers only (TEAM_SIGNUP refuses TEAM_GROUPS).
  const who = { business: ctx.cfg.team.business, role: await roleOf(ctx, msg.phone) };
  if (ctx.cfg.team.log === "all" && !p) await queue(ctx, msg, msg.chat, who, info.profileName, "message", null, msg.text);
  if (p) {
    await tagIntent(ctx, msg.id, `team_${p.command}`);
    await queue(ctx, msg, msg.chat, who, info.profileName, "command", p.command, p.text);
  } else if (asked) {
    await tagIntent(ctx, msg.id, "team_ask");
    await queue(ctx, msg, msg.chat, who, info.profileName, "command", "ask", asked);
  } else await tagIntent(ctx, msg.id, "team_message");
}

/** Owners: GROUP CREATE <name>, GROUP LINK, GROUP RESET [name]. */
async function groupCommand(ctx: Ctx, msg: Incoming, groups: WaGroups): Promise<void> {
  const [, verb = "", ...rest] = msg.text.trim().split(/\s+/);
  const name = rest.join(" ").trim();
  const active = await ctx.db.select().from(teamGroups).where(eq(teamGroups.status, "active"));
  await tagIntent(ctx, msg.id, `team_group_${verb.toLowerCase() || "help"}`);
  try {
    switch (verb.toUpperCase()) {
      case "CREATE": {
        if (!name) return void (await sendText(ctx, msg.phone, "Give the group a name: GROUP CREATE Kitchen team"));
        // A retried message must not make a second group.
        if (!(await kvFirstTime(ctx.db, `team_group_create:${msg.id}`, ctx.now()))) return;
        await groups.create({ subject: name, description: `${ctx.cfg.businessName} team` });
        await sendText(ctx, msg.phone, `Making the group "${name.slice(0, 128)}". I'll send the invite link here when WhatsApp confirms it (usually seconds). Groups hold up to 8 people.`);
        return;
      }
      case "LINK": {
        if (!active.length) return void (await sendText(ctx, msg.phone, "There's no group yet. Send GROUP CREATE <name>."));
        const lines = [];
        for (const g of active) lines.push(`*${g.subject}*\n${g.inviteLink ?? (await saveLink(ctx, g.groupId, await groups.inviteLink(g.groupId)))}`);
        await sendText(ctx, msg.phone, `Forward the link to people you want in the group:\n\n${lines.join("\n\n")}`);
        return;
      }
      case "RESET": {
        const g = name ? active.find((x) => x.subject.toLowerCase() === name.toLowerCase()) : active.length === 1 ? active[0] : undefined;
        if (!g) return void (await sendText(ctx, msg.phone, active.length ? `Which group? ${active.map((x) => `GROUP RESET ${x.subject}`).join(" · ")}` : "There's no group yet."));
        const link = await saveLink(ctx, g.groupId, await groups.resetInviteLink(g.groupId));
        await sendText(ctx, msg.phone, `New link for *${g.subject}* (the old one no longer works):\n${link}`);
        return;
      }
      default:
        await sendText(ctx, msg.phone, GROUP_HELP.trim());
    }
  } catch (e) {
    log.error("group command failed", { alert: "team_group_failed", verb, ...errFields(e) });
    await sendText(ctx, msg.phone, "WhatsApp refused that group request. Groups need an Official Business Account on this number. The details went to the operator.");
  }
}

async function saveLink(ctx: Pick<Ctx, "db" | "now">, groupId: string, link: string): Promise<string> {
  await ctx.db.update(teamGroups).set({ inviteLink: link, updatedAt: ctx.now() }).where(eq(teamGroups.groupId, groupId));
  return link;
}

const str = (x: unknown) => (typeof x === "string" && x ? x : null);

/** Groups API webhooks: keep the group list and links current, tell the owners about new groups. */
export async function onGroupUpdate(deps: Deps, field: GroupField, u: Record<string, unknown>): Promise<void> {
  const now = deps.now();
  const groupId = str(u.group_id);
  const type = str(u.type);
  const errors = Array.isArray(u.errors) && u.errors.length ? u.errors : null;
  const ctx = { ...deps, out: { prefix: `team:${field}:${groupId ?? str(u.request_id) ?? "?"}:${type ?? "?"}`, n: 0 } };
  if (errors) {
    await notifyOps(ctx, "team_group_failed", `Groups API ${type ?? field} failed: ${JSON.stringify(errors).slice(0, 400)}`, { groupId });
    if (type === "group_create") await notifyOwners(ctx, "WhatsApp couldn't make the group. The details went to the operator.");
    return;
  }
  if (!groupId) return void log.warn("group webhook without group_id", { field, type });

  if (type === "group_create") {
    const subject = str(u.subject) ?? "(unnamed)";
    const link = str(u.invite_link);
    const [before] = await deps.db.select({ s: teamGroups.subject }).from(teamGroups).where(eq(teamGroups.groupId, groupId));
    await deps.db
      .insert(teamGroups)
      .values({ groupId, subject, inviteLink: link, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: teamGroups.groupId, set: { subject, inviteLink: link, status: "active", updatedAt: now } });
    if (!before) await notifyOwners(ctx, `✅ Group *${subject}* is ready. Forward this link to the people who should join (up to 8):\n${link ?? "send GROUP LINK to get it"}`);
    return;
  }
  const status = type === "group_delete" ? "deleted" : type === "group_suspend" ? "suspended" : type === "group_suspend_cleared" ? "active" : null;
  if (status) {
    await deps.db.update(teamGroups).set({ status, updatedAt: now }).where(eq(teamGroups.groupId, groupId));
    if (status === "suspended") await notifyOps(ctx, "team_group_suspended", `WhatsApp suspended the team group ${groupId}.`, { groupId });
    return;
  }
  // Joins, leaves and settings: nothing to keep beyond the log for now.
  log.info("group update", { field, type, groupId });
}

/** A group chat is ours to post in while it's active (replyAllowed treats it like staff). */
export async function isOurGroup(ctx: Pick<Ctx, "db">, chat: string): Promise<boolean> {
  const id = groupIdOf(chat);
  if (!id) return false;
  const [g] = await ctx.db
    .select({ id: teamGroups.groupId })
    .from(teamGroups)
    .where(and(eq(teamGroups.groupId, id), eq(teamGroups.status, "active")));
  return !!g;
}
