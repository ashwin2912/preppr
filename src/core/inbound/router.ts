import { and, count, eq, gte } from "drizzle-orm";
import type { DB } from "../db/client";
import { inbox, messages, rawWebhooks, type InboxRow, type RawWebhookRow } from "../db/schema";
import type { Ctx } from "../ctx";
import { log } from "../lib/log";
import { normalizePhone } from "../lib/phone";
import { effectiveMode, isStaff, notifyOps, sendText } from "../wa/send";
import { recordStatuses } from "../wa/statuses";
import { type Incoming, type InboundMessage } from "../wa/types";
import { dedupeKey, detectShape, normalizeInbound, type InboundEvent } from "../wa/normalize";
import { recordContacts, recordEchoes, recordHistory } from "./coexistence";
import { recordAccountUpdate } from "../signup/trail";
import { tagIntent } from "./state";
import { moduleFor, modulesOf } from "../module";
import { groupChat, isGroupChat } from "../wa/groups";

export type Deps = Omit<Ctx, "db"> & { db: DB };

export function toIncoming(m: InboundMessage, phone: string): Incoming {
  const reply = m.interactive?.button_reply ?? m.interactive?.list_reply;
  if (isGroupChat(phone)) {
    // The inbox row is keyed by the group; the sender is inside the payload.
    const userId = (m as { from_user_id?: unknown }).from_user_id;
    const sender = normalizePhone(m.from) ?? (typeof userId === "string" && userId ? `user:${userId}` : "unknown");
    return { id: m.id, phone: sender, type: m.type, text: m.text?.body ?? "", replyId: null, raw: m, chat: phone };
  }
  return {
    id: m.id,
    phone,
    type: m.type,
    text: m.text?.body ?? reply?.title ?? m.button?.text ?? "",
    replyId: reply?.id ?? m.button?.payload ?? null,
    raw: m,
  };
}

/**
 * Webhook side: save the body exactly as received. Must finish before the
 * webhook returns 200; a throw means "not saved" and the webhook returns 500
 * so the provider redelivers. Duplicate deliveries stop at the dedupe key.
 * Returns true if this delivery is new.
 * `receivedAt`: when it really arrived, for a body stored later than that.
 */
export async function storeWebhook(deps: Deps, raw: string, body: unknown, receivedAt?: Date): Promise<boolean> {
  const now = receivedAt ?? deps.now();
  const inserted = await deps.db
    .insert(rawWebhooks)
    .values({ dedupeKey: dedupeKey(body, raw), provider: deps.cfg.waProvider, shape: detectShape(body), body: body as object, receivedAt: now, createdAt: now, nextAttemptAt: now })
    .onConflictDoNothing()
    .returning({ id: rawWebhooks.id });
  if (!inserted.length) log.info("duplicate webhook ignored");
  return inserted.length > 0;
}

/** Worker side: one stored webhook body → inbox rows, statuses, echoes, history, contacts. */
export async function processWebhook(deps: Deps, row: RawWebhookRow): Promise<number> {
  return applyEvents(deps, normalizeInbound(row.body), row.receivedAt, row.id);
}

/**
 * Acts on normalized events. Every step is idempotent (unique wamids, upserts),
 * so a retried webhook row or a re-imported file changes nothing twice.
 * Returns how many customer messages were queued.
 */
export async function applyEvents(deps: Deps, events: InboundEvent[], receivedAt: Date, rawId?: number): Promise<number> {
  let queued = 0;
  for (const ev of events) {
    switch (ev.kind) {
      case "message":
        if (await enqueueMessage(deps, ev.message, ev.profileName, receivedAt)) queued++;
        break;
      case "group_message":
        if (await enqueueGroupMessage(deps, ev.message, ev.groupId, ev.profileName, receivedAt)) queued++;
        break;
      case "group_update":
        for (const m of modulesOf(deps.cfg)) await m.onGroupUpdate?.(deps, ev.field, ev.update);
        if (!modulesOf(deps.cfg).some((m) => m.onGroupUpdate)) log.info("group webhook, no module for groups", { field: ev.field });
        break;
      case "status":
        await recordStatuses(deps, ev.statuses);
        break;
      case "echo":
        await recordEchoes(deps, ev.echoes);
        break;
      case "history_batch":
        await recordHistory(deps, ev.chunks);
        break;
      case "contacts_sync":
        await recordContacts(deps, ev.items);
        break;
      case "history_declined":
        await notifyOps(
          { ...deps, out: { prefix: `ops:history_declined:${rawId ?? receivedAt.getTime()}`, n: 0 } },
          "history_declined",
          "⚠️ WhatsApp history sync was declined in the Business app (error 2593109). Past chats won't be imported; use pnpm import:chat-export if needed.",
        );
        break;
      case "account_update":
        await recordAccountUpdate(deps, ev, rawId);
        break;
      case "ignored":
        log.info("ignored webhook field", { field: ev.field });
        break;
      case "unknown":
        log.error("unrecognized webhook payload kept in raw_webhooks", { alert: "webhook_unknown_shape", rawId, reason: ev.reason });
        break;
    }
  }
  return queued;
}

/** One customer message into the inbox, stamped with webhook receipt time (exact 24 h window). */
async function enqueueMessage(deps: Deps, m: InboundMessage, profileName: string | null, receivedAt: Date): Promise<boolean> {
  const phone = normalizePhone(m.from);
  if (!phone) {
    log.warn("bad sender number", { from: m.from });
    return false;
  }
  const inserted = await deps.db
    .insert(inbox)
    .values({ waMessageId: m.id, phone, payload: m, profileName, createdAt: receivedAt, nextAttemptAt: deps.now() })
    .onConflictDoNothing()
    .returning({ id: inbox.id });
  if (!inserted.length) log.info("duplicate delivery ignored", { id: m.id });
  return inserted.length > 0;
}

/** A group message into the inbox under the group's chat key: one group's messages stay in order. */
async function enqueueGroupMessage(deps: Deps, m: InboundMessage, groupId: string, profileName: string | null, receivedAt: Date): Promise<boolean> {
  const inserted = await deps.db
    .insert(inbox)
    .values({ waMessageId: m.id, phone: groupChat(groupId), payload: m, profileName, createdAt: receivedAt, nextAttemptAt: deps.now() })
    .onConflictDoNothing()
    .returning({ id: inbox.id });
  if (!inserted.length) log.info("duplicate delivery ignored", { id: m.id });
  return inserted.length > 0;
}

export const RATE_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 };

/**
 * Worker side: handle one claimed inbox row. The worker guarantees one row per
 * phone at a time, in arrival order, so no long transaction or lock is held
 * here (the model call can take seconds). Throws to ask the worker to retry.
 */
export async function handleInbound(deps: Deps, row: InboxRow) {
  const msg = toIncoming(row.payload, row.phone);
  const phone = row.phone;

  // Retries find this row already there. Stamped with receipt time so the 24h window is exact.
  await deps.db
    .insert(messages)
    .values({
      waMessageId: msg.id,
      phone,
      direction: "in",
      type: msg.type,
      body: msg.text || null,
      raw: row.payload,
      createdAt: row.createdAt,
    })
    .onConflictDoNothing();

  const ctx: Ctx = { ...deps, out: { prefix: msg.id, n: 0 } };

  if (!(await rateLimitExempt(ctx, phone))) {
    const since = new Date(row.createdAt.getTime() - RATE_LIMIT.windowMs);
    const [{ n }] = (await deps.db
      .select({ n: count() })
      .from(messages)
      .where(and(eq(messages.phone, phone), eq(messages.direction, "in"), gte(messages.createdAt, since)))) as [{ n: number }];
    if (n > RATE_LIMIT.max) {
      log.warn("rate limited", { phone, n });
      await tagIntent(ctx, msg.id, "rate_limited");
      return;
    }
  }

  if (msg.chat) return routeGroup(ctx, { ...msg, chat: msg.chat }, row.profileName);
  await route(ctx, msg, row.profileName, row.attempts === 1);
}

/** Group messages go only to modules that handle groups; no read receipts there. */
async function routeGroup(ctx: Ctx, msg: Incoming & { chat: string }, profileName: string | null) {
  const mods = modulesOf(ctx.cfg).filter((m) => m.handleGroup);
  if (!mods.length) {
    log.info("group message, no module for groups", { chat: msg.chat });
    await tagIntent(ctx, msg.id, "group_unhandled");
    return;
  }
  for (const m of mods) await m.handleGroup!(ctx, msg, { profileName, markRead: async () => {} });
}

async function rateLimitExempt(ctx: Ctx, phone: string): Promise<boolean> {
  for (const m of modulesOf(ctx.cfg)) if (await m.rateLimitExempt?.(ctx, phone)) return true;
  return false;
}

/** Called once an inbox row has used up its retries. */
export async function inboundFailed(deps: Deps, row: InboxRow, error?: unknown) {
  const ctx: Ctx = { ...deps, out: { prefix: `${row.waMessageId}:failed`, n: 0 } };
  for (const m of modulesOf(deps.cfg)) if (await m.inboundFailed?.(ctx, row, error)) return;
  await sendText(ctx, row.phone, "Sorry, something went wrong on our side. Please try again in a minute 🙏");
}

async function route(ctx: Ctx, msg: Incoming, profileName: string | null, firstAttempt: boolean) {
  // Only once the bot will answer: with a shared number, an unread chat is the owner's cue.
  const markRead = async () => {
    if (!firstAttempt) return;
    // Shadow/assist/BOT OFF: leave the chat unread so the owner sees it in the app.
    if (!(await isStaff(ctx, msg.phone)) && (await effectiveMode(ctx)) !== "live") return;
    void ctx.wa.markReadTyping(msg.id);
  };
  // The module this message is for, else the first that knows the phone by role, else the fallback (kitchen customers).
  const target = await moduleFor(ctx, msg);
  for (const m of modulesOf(ctx.cfg)) await m.observe?.(ctx, msg, { profileName, markRead });
  if (!target?.module.handle) {
    log.info("no module for sender, bot silent", { phone: msg.phone });
    await tagIntent(ctx, msg.id, "unclaimed");
    return;
  }
  if (target.claimed) await markRead();
  ctx.passOn = async (m) => {
    for (const other of modulesOf(ctx.cfg)) if (other !== target.module && (await other.answers?.(ctx, m))) return true;
    return false;
  };
  await target.module.handle(ctx, msg, { profileName, markRead });
}
