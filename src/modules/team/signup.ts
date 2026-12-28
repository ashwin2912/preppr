import { kvDelete, kvFirstTime, kvGet, kvSet } from "../../core/db/kv";
import { tagIntent } from "../../core/inbound/state";
import { localDate, zonedInstant } from "../../core/lib/time";
import type { InboundInfo } from "../../core/module";
import { notifyOps, send, sendText } from "../../core/wa/send";
import type { Incoming } from "../../core/wa/types";
import { activeKey, activeOf, directoryOf, HELP, joinCodeIn, parseCommand, queue, signupKey, whoIs } from "./chat";
import type { Ctx } from "./ctx";
import type { Business, Membership } from "./directory";

/**
 * A signup number (TEAM_SIGNUP=1): anyone can text it.
 *
 *   stranger "hi"           → what this is + "what's your business called?"
 *   "Acme Bakery"           → [Create it] [Change name]
 *   Create it               → business made, they're the owner, invite link to forward
 *   teammate opens the link → "JOIN AB12CD" prefilled → on the team
 *
 * After that, everything a teammate writes goes to their business's brain.
 */

type Signup = { step: "name" } | { step: "confirm"; name: string };

const NAME_MIN = 2;
const NAME_MAX = 60;
/** A half-finished signup is forgotten after a day. */
const SIGNUP_TTL_MS = 24 * 60 * 60 * 1000;

const WELCOME = `Hi 👋 I'm Vybd.

I keep your team's notes, decisions and answers in one place, right here in WhatsApp. Your team texts me; I remember, and answer when asked.

To set up your business, what's it called?

(If a teammate sent you an invite link, open that instead.)`;

const TEAM_HELP = `

*Your team*
*/team* — who's on it
*/invite* — the link for new people (owners; */invite new* replaces it)
*/remove Ravi* — take someone off (owners)
*/switch* — if you're on more than one team
*/leave* — leave this team
*/new* — set up another business`;

export const inviteLink = (ctx: Ctx, code: string) => `https://wa.me/${ctx.cfg.botNumber}?text=${encodeURIComponent(`JOIN ${code}`)}`;

const say = (ctx: Ctx, to: string, body: string) => sendText(ctx, to, body);

/** Everything one-to-one on a signup number. */
export async function handleSignupNumber(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void> {
  const dir = directoryOf(ctx);
  const code = !msg.replyId ? joinCodeIn(msg.text) : null;
  if (code) {
    await info.markRead();
    return join(ctx, msg, info, code);
  }

  const state = await signupState(ctx, msg.phone);
  if (state) {
    await info.markRead();
    return continueSignup(ctx, msg, info, state);
  }

  const all = await dir.membershipsOf(msg.phone);
  const me = await activeOf(ctx, msg.phone, all);
  if (!me) {
    // A stranger: say what this is and start the signup. Not for reactions and the like.
    if (!msg.text.trim() && !msg.replyId) return void (await tagIntent(ctx, msg.id, "team_no_text"));
    await info.markRead();
    await tagIntent(ctx, msg.id, "team_signup_start");
    await kvSet(ctx.db, signupKey(msg.phone), { step: "name", at: ctx.now().toISOString() }, ctx.now());
    await say(ctx, msg.phone, WELCOME);
    return;
  }

  if (msg.replyId) return void (await tagIntent(ctx, msg.id, "team_stale_button"));
  const text = msg.text.trim();
  if (!text.startsWith("/")) return void (await tagIntent(ctx, msg.id, "team_message")); // kept by `observe`
  await info.markRead();
  const [word = "", ...rest] = text.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (word.toLowerCase()) {
    case "help":
      await tagIntent(ctx, msg.id, "team_help");
      return void (await say(ctx, msg.phone, `You're on *${me.business.name}*.\n\n${HELP}${TEAM_HELP}`));
    case "team":
      return cmdTeam(ctx, msg, me);
    case "invite":
      return cmdInvite(ctx, msg, me, arg.toLowerCase() === "new");
    case "remove":
      return cmdRemove(ctx, msg, info, me, arg);
    case "switch":
      return cmdSwitch(ctx, msg, all, arg);
    case "leave":
      return cmdLeave(ctx, msg, info, me);
    case "new":
      await tagIntent(ctx, msg.id, "team_signup_start");
      await kvSet(ctx.db, signupKey(msg.phone), { step: "name", at: ctx.now().toISOString() }, ctx.now());
      return void (await say(ctx, msg.phone, "Setting up another business. What's it called? (Send *cancel* to stop.)"));
  }
  const p = parseCommand(text);
  if (!p || p.command === "help") return void (await say(ctx, msg.phone, `I don't know that one. Send */help* for the list.`));
  await tagIntent(ctx, msg.id, `team_${p.command}`);
  await queue(ctx, msg, msg.phone, { business: me.business.id, role: me.role }, info.profileName, "command", p.command, p.text);
}

async function signupState(ctx: Ctx, phone: string): Promise<Signup | null> {
  const s = await kvGet<Signup & { at: string }>(ctx.db, signupKey(phone));
  if (!s) return null;
  if (ctx.now().getTime() - new Date(s.at).getTime() > SIGNUP_TTL_MS) {
    await kvDelete(ctx.db, signupKey(phone));
    return null;
  }
  return s;
}

async function continueSignup(ctx: Ctx, msg: Incoming, info: InboundInfo, state: Signup): Promise<void> {
  const text = msg.text.trim();
  if (!msg.replyId && /^(cancel|stop)$/i.test(text)) {
    await kvDelete(ctx.db, signupKey(msg.phone));
    await tagIntent(ctx, msg.id, "team_signup_cancel");
    return void (await say(ctx, msg.phone, "OK, stopped. Text me any time to start again."));
  }
  if (msg.replyId === "team_signup_no") {
    await kvSet(ctx.db, signupKey(msg.phone), { step: "name", at: ctx.now().toISOString() }, ctx.now());
    return void (await say(ctx, msg.phone, "Sure. What's the business called?"));
  }
  if (msg.replyId === "team_signup_yes" && state.step === "confirm") return create(ctx, msg, info, state.name);
  if (msg.replyId) return void (await tagIntent(ctx, msg.id, "team_stale_button"));

  // Any text while signing up is the business name (again).
  const name = text.replace(/\s+/g, " ");
  if (name.length < NAME_MIN || name.length > NAME_MAX || !/[\p{L}\p{N}]/u.test(name))
    return void (await say(ctx, msg.phone, `The name should be ${NAME_MIN} to ${NAME_MAX} characters. What's the business called?`));
  await kvSet(ctx.db, signupKey(msg.phone), { step: "confirm", name, at: ctx.now().toISOString() }, ctx.now());
  await tagIntent(ctx, msg.id, "team_signup_name");
  await send(ctx, {
    kind: "buttons",
    to: msg.phone,
    body: `Set up *${name}*, with you as the owner?`,
    buttons: [
      { id: "team_signup_yes", title: "Create it" },
      { id: "team_signup_no", title: "Change name" },
    ],
  });
}

async function create(ctx: Ctx, msg: Incoming, info: InboundInfo, name: string): Promise<void> {
  const dir = directoryOf(ctx);
  const cap = ctx.cfg.team.signup!;
  const day = zonedInstant(localDate(ctx.now(), ctx.cfg.tz), "00:00", ctx.cfg.tz);
  if ((await dir.createdSince(new Date(0), msg.phone)) >= cap.perPhone) {
    await kvDelete(ctx.db, signupKey(msg.phone));
    return void (await say(ctx, msg.phone, `You've already set up ${cap.perPhone} businesses from this number, which is the limit for now.`));
  }
  if ((await dir.createdSince(day)) >= cap.dailyCap) {
    if (await kvFirstTime(ctx.db, `team_signup_cap:${day.toISOString()}`, ctx.now()))
      await notifyOps(ctx, "team_signup_cap", `Team signups hit today's limit (${cap.dailyCap}). Raise TEAM_SIGNUP_DAILY_CAP if this is real demand.`);
    return void (await say(ctx, msg.phone, "We've reached today's limit for new businesses. Please try again tomorrow; your business name is saved."));
  }
  const { business, inviteCode } = await dir.create({ name, ownerPhone: msg.phone, ownerName: info.profileName });
  await kvDelete(ctx.db, signupKey(msg.phone));
  await kvSet(ctx.db, activeKey(msg.phone), business.id, ctx.now());
  await tagIntent(ctx, msg.id, "team_signup_done");
  await queue(ctx, msg, msg.phone, { business: business.id, role: "owner" }, info.profileName, "business_created", null, business.name);
  await say(
    ctx,
    msg.phone,
    `✅ *${business.name}* is set up, and you're the owner.

*Invite your team:* forward them this link. Opening it starts a chat with me, and they're in.
${inviteLink(ctx, inviteCode)}

${HELP}${TEAM_HELP}`,
  );
}

async function join(ctx: Ctx, msg: Incoming, info: InboundInfo, code: string): Promise<void> {
  const dir = directoryOf(ctx);
  await kvDelete(ctx.db, signupKey(msg.phone));
  const r = await dir.join(code, msg.phone, info.profileName);
  if (!r) {
    await tagIntent(ctx, msg.id, "team_join_bad_code");
    return void (await say(ctx, msg.phone, "That invite doesn't work any more. Ask the person who sent it for a new link, or text me *hi* to set up your own business."));
  }
  await kvSet(ctx.db, activeKey(msg.phone), r.business.id, ctx.now());
  await tagIntent(ctx, msg.id, r.already ? "team_join_again" : "team_join");
  if (r.already) return void (await say(ctx, msg.phone, `You're already on *${r.business.name}*. Send */help* for what I can do.`));
  await queue(ctx, msg, msg.phone, { business: r.business.id, role: "staff" }, info.profileName, "member_joined", null, info.profileName ?? msg.phone);
  await say(ctx, msg.phone, `Welcome to *${r.business.name}* 👋\n\nAnything you write here is kept for the team.\n\n${HELP}${TEAM_HELP}`);
  await tellOwners(ctx, r.business, `${info.profileName ?? msg.phone} joined *${r.business.name}*.`, msg.phone);
}

/** Owners hear about joins and leaves, when their 24 h window is open (else it's in /team). */
async function tellOwners(ctx: Ctx, business: Business, body: string, except: string) {
  for (const p of await directoryOf(ctx).people(business.id)) if (p.role === "owner" && p.phone !== except) await send(ctx, { kind: "text", to: p.phone, body });
}

async function cmdTeam(ctx: Ctx, msg: Incoming, me: Membership) {
  await tagIntent(ctx, msg.id, "team_list");
  const people = await directoryOf(ctx).people(me.business.id);
  const owner = me.role === "owner";
  const lines = people.map((p) => `• ${p.name ?? "(no name)"}${p.role === "owner" ? " (owner)" : ""}${owner ? ` ${p.phone}` : ""}`);
  await say(ctx, msg.phone, `*${me.business.name}* — ${people.length} ${people.length === 1 ? "person" : "people"}\n${lines.join("\n")}${owner ? "\n\nAdd people with */invite*." : ""}`);
}

async function cmdInvite(ctx: Ctx, msg: Incoming, me: Membership, reset: boolean) {
  await tagIntent(ctx, msg.id, reset ? "team_invite_new" : "team_invite");
  if (me.role !== "owner") return void (await say(ctx, msg.phone, "Only an owner can share the invite link. Ask them for it."));
  const code = await directoryOf(ctx).inviteCode(me.business.id, reset);
  await say(ctx, msg.phone, `${reset ? "New invite link (the old one no longer works)" : "Invite link"} for *${me.business.name}*. Forward it to your team:\n${inviteLink(ctx, code)}`);
}

async function cmdRemove(ctx: Ctx, msg: Incoming, info: InboundInfo, me: Membership, who: string) {
  await tagIntent(ctx, msg.id, "team_remove");
  if (me.role !== "owner") return void (await say(ctx, msg.phone, "Only an owner can take people off the team."));
  const dir = directoryOf(ctx);
  const people = await dir.people(me.business.id);
  const q = who.toLowerCase().replace(/[^\p{L}\p{N}+ ]/gu, "").trim();
  const digits = q.replace(/\D/g, "");
  const hits = q
    ? people.filter((p) => p.role !== "owner" && ((digits.length >= 4 && p.phone.endsWith(digits)) || (p.name ?? "").toLowerCase() === q || (p.name ?? "").toLowerCase().split(" ")[0] === q))
    : [];
  if (hits.length !== 1)
    return void (await say(ctx, msg.phone, hits.length ? `More than one match: ${hits.map((p) => `${p.name} ${p.phone}`).join(", ")}. Use the number.` : "Who? Send */remove* with their name or number, as */team* shows it. Owners can't be removed here."));
  const p = hits[0]!;
  await dir.remove(me.business.id, p.phone, "removed");
  await queue(ctx, msg, msg.phone, { business: me.business.id, role: "owner" }, info.profileName, "member_left", null, p.name ?? p.phone);
  await say(ctx, msg.phone, `${p.name ?? p.phone} is off *${me.business.name}*. If the invite link went further than it should have, send */invite new*.`);
}

async function cmdSwitch(ctx: Ctx, msg: Incoming, all: Membership[], arg: string) {
  await tagIntent(ctx, msg.id, "team_switch");
  if (all.length < 2) return void (await say(ctx, msg.phone, `You're only on *${all[0]!.business.name}*.`));
  const n = Number(arg);
  if (Number.isInteger(n) && n >= 1 && n <= all.length) {
    const b = all[n - 1]!.business;
    await kvSet(ctx.db, activeKey(msg.phone), b.id, ctx.now());
    return void (await say(ctx, msg.phone, `Now talking for *${b.name}*.`));
  }
  const current = await activeOf(ctx, msg.phone, all);
  await say(ctx, msg.phone, `You're on ${all.length} teams:\n${all.map((m, i) => `${i + 1}. ${m.business.name}${m.business.id === current?.business.id ? " ← now" : ""}`).join("\n")}\n\nSend */switch 2* to change.`);
}

async function cmdLeave(ctx: Ctx, msg: Incoming, info: InboundInfo, me: Membership) {
  await tagIntent(ctx, msg.id, "team_leave");
  if (me.role === "owner") return void (await say(ctx, msg.phone, "Owners can't leave their own business here yet. Contact Vybd support if you need to."));
  await directoryOf(ctx).remove(me.business.id, msg.phone, "left");
  await kvDelete(ctx.db, activeKey(msg.phone));
  await queue(ctx, msg, msg.phone, { business: me.business.id, role: me.role }, info.profileName, "member_left", null, info.profileName ?? msg.phone);
  await say(ctx, msg.phone, `You've left *${me.business.name}*. Nothing more you write goes to their team.`);
  await tellOwners(ctx, me.business, `${info.profileName ?? msg.phone} left *${me.business.name}*.`, msg.phone);
}

/** Members of a signup number are claimed by the team module (everyone else falls back to it). */
export async function onTeam(ctx: Ctx, phone: string): Promise<boolean> {
  return (await whoIs(ctx, phone)) !== null;
}
