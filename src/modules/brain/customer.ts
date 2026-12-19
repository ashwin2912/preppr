import { and, count, eq, gte } from "drizzle-orm";
import type { InboundInfo } from "../../core/module";
import { kvDelete, kvFirstTime, kvGet, kvSet } from "../../core/db/kv";
import { tagIntent } from "../../core/inbound/state";
import { localDate, zonedInstant } from "../../core/lib/time";
import { botOff, effectiveMode, notifyOwners, sendText, setBotOff } from "../../core/wa/send";
import { MEDIA_TYPES, type Incoming } from "../../core/wa/types";
import type { Ctx } from "./ctx";
import { brainEvents } from "./schema";

/** The owner replied in the Business app: the brain stays out of that chat this long. */
export const PAUSE_MS = 4 * 60 * 60 * 1000;

const stopKey = (phone: string) => `brain_stop:${phone}`;
const pauseKey = (phone: string) => `brain_pause:${phone}`;

export const optedOut = async (ctx: Pick<Ctx, "db">, phone: string) => (await kvGet(ctx.db, stopKey(phone))) !== null;

export async function paused(ctx: Pick<Ctx, "db" | "now">, phone: string): Promise<boolean> {
  const until = await kvGet<string>(ctx.db, pauseKey(phone));
  return !!until && new Date(until) > ctx.now();
}

export const pause = (ctx: Pick<Ctx, "db" | "now">, phone: string) => kvSet(ctx.db, pauseKey(phone), new Date(ctx.now().getTime() + PAUSE_MS).toISOString(), ctx.now());

/** Queue the message for the brain, within the day's cap. The lane (lane.ts) calls the brain. */
export async function askLater(ctx: Ctx, msg: Incoming, name: string | null): Promise<void> {
  const now = ctx.now();
  const eventId = `evt_${msg.id}`;
  const [seen] = await ctx.db.select({ id: brainEvents.id }).from(brainEvents).where(eq(brainEvents.eventId, eventId));
  if (!seen) {
    const day = localDate(now, ctx.cfg.tz);
    const [{ n }] = (await ctx.db
      .select({ n: count() })
      .from(brainEvents)
      .where(gte(brainEvents.createdAt, zonedInstant(day, "00:00", ctx.cfg.tz)))) as [{ n: number }];
    if (Number(n) >= ctx.cfg.brain.dailyCap) {
      await tagIntent(ctx, msg.id, "brain_capped");
      if (await kvFirstTime(ctx.db, `brain_cap:${day}`, now)) await notifyOwners(ctx, `⚠️ The assistant reached today's limit of ${ctx.cfg.brain.dailyCap} messages. Customers are told a person will reply.`);
      // Once a day per customer, not on every message.
      if (await kvFirstTime(ctx.db, `brain_cap:${day}:${msg.phone}`, now)) await sendText(ctx, msg.phone, "Thanks for your message! We can't reply automatically right now. Someone will get back to you.");
      return;
    }
  }
  await ctx.db.insert(brainEvents).values({ eventId, phone: msg.phone, name, text: msg.text, createdAt: now, nextAttemptAt: now }).onConflictDoNothing();
  await tagIntent(ctx, msg.id, "brain");
  ctx.kick?.();
}

/** A customer message when no other module takes customers. */
export async function handleCustomer(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void> {
  const word = msg.text.trim().toUpperCase();
  if (word === "STOP") {
    await kvSet(ctx.db, stopKey(msg.phone), ctx.now().toISOString(), ctx.now());
    await sendText(ctx, msg.phone, "OK, we won't message you any more. Send START to chat with us again.");
    return;
  }
  if (word === "START" && (await optedOut(ctx, msg.phone))) {
    await kvDelete(ctx.db, stopKey(msg.phone));
    await sendText(ctx, msg.phone, "Welcome back! How can we help?");
    return;
  }
  if (await optedOut(ctx, msg.phone)) return tagIntent(ctx, msg.id, "opted_out");
  // BOT OFF, or a person is in the chat: theirs to answer.
  if ((await botOff(ctx)) || (await paused(ctx, msg.phone))) return tagIntent(ctx, msg.id, "takeover_silent");
  if (!msg.text.trim()) {
    // Reactions, system notices and the like need no answer.
    if (!MEDIA_TYPES.has(msg.type) || msg.type === "sticker") return tagIntent(ctx, msg.id, "no_text");
    await info.markRead();
    await sendText(ctx, msg.phone, "Sorry, I can only read text messages. Could you type that out?");
    return;
  }
  await info.markRead();
  await askLater(ctx, msg, info.profileName);
}

/** Another module (the kitchen) can't answer this; it already checked blocked, paused and unknown senders. */
export async function answerFor(ctx: Ctx, msg: Incoming): Promise<boolean> {
  if (!msg.text.trim() || (await botOff(ctx)) || (await optedOut(ctx, msg.phone)) || (await paused(ctx, msg.phone))) return false;
  await askLater(ctx, msg, null);
  return true;
}

/** The owner: the kill switch and a status line. Never forwarded to the customers' brain. */
export async function handleOwner(ctx: Ctx, msg: Incoming): Promise<void> {
  const word = msg.text.trim().toUpperCase();
  if (word === "BOT OFF" || word === "BOT ON") {
    await setBotOff(ctx, word === "BOT OFF");
    if (word === "BOT OFF") return void (await sendText(ctx, msg.phone, "🛑 The assistant is OFF: customers get no replies from it. Send BOT ON to turn it back on."));
  }
  const mode = await effectiveMode(ctx);
  const day = zonedInstant(localDate(ctx.now(), ctx.cfg.tz), "00:00", ctx.cfg.tz);
  const [{ n }] = (await ctx.db.select({ n: count() }).from(brainEvents).where(gte(brainEvents.createdAt, day))) as [{ n: number }];
  const [{ f }] = (await ctx.db
    .select({ f: count() })
    .from(brainEvents)
    .where(and(gte(brainEvents.createdAt, day), eq(brainEvents.status, "failed")))) as [{ f: number }];
  const state = mode === "live" ? "ON and replying to customers" : (await botOff(ctx)) ? "OFF" : "recording only, not replying to customers yet";
  await sendText(ctx, msg.phone, `The assistant is ${state}.\nToday: ${n} messages handled, ${f} it couldn't answer.\n\nSend BOT OFF or BOT ON.`);
}
