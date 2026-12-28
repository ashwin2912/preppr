import { and, count, gte, like, lt, sql } from "drizzle-orm";
import { kv } from "../db/schema";
import type { Deps } from "../inbound/router";
import { log } from "../lib/log";
import { notifyOps } from "../wa/send";

/**
 * Embedded Signup trail: every step the signup page and the server saw, so a
 * signup that stops halfway can be traced afterwards (`pnpm wa:signup:status`).
 *
 * kv rows, one per step so concurrent page reports never overwrite each other:
 *   signup_step:<attempt>:<ms>:<rand>   { at, attempt, owner, from, stage, ...fields }
 *   meta_signup:<waba_id>:<event>       Meta's account_update (PARTNER_ADDED, PARTNER_APP_INSTALLED)
 * Never holds the login code or a token.
 */

export const ATTEMPT_RE = /^[A-Za-z0-9_-]{8,40}$/;
/** A page can't fill the table: steps per attempt are capped. */
export const MAX_STEPS = 80;

export const PAGE_STAGES = [
  "page_loaded",
  "sdk_loaded",
  "sdk_timeout",
  "connect_clicked",
  "login_callback",
  "meta_message",
  "waiting",
  "post_start",
  "post_result",
  "js_error",
  "page_hidden",
] as const;

/** Stages that mean something went wrong; logged as WARNING. */
const BAD = new Set(["sdk_timeout", "js_error", "failed", "exchange_failed", "subscribe_failed", "lookup_failed"]);

const SECRET_KEYS = /^(code|access_token|token|client_secret|t)$/i;

/** Keeps a page-sent detail small and flat: primitives only, short strings, no secrets. */
export function cleanDetail(detail: unknown): Record<string, unknown> {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail).slice(0, 20)) {
    if (k.length > 40 || SECRET_KEYS.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 300);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 10).map((x) => String(x).slice(0, 60));
  }
  return out;
}

/** Saves and logs one step of a signup attempt. Returns false when the attempt already has MAX_STEPS. */
export async function recordStep(
  deps: Deps,
  attempt: string,
  owner: string,
  from: "page" | "server",
  stage: string,
  fields: Record<string, unknown> = {},
): Promise<boolean> {
  const now = deps.now();
  const prefix = `signup_step:${attempt}:`;
  const [{ n }] = (await deps.db.select({ n: count() }).from(kv).where(like(kv.key, `${prefix}%`))) as [{ n: number }];
  if (Number(n) >= MAX_STEPS) return false;
  const step = { at: now.toISOString(), attempt, owner, from, stage, ...fields };
  // Clock time, then a high-resolution tiebreak so steps in the same millisecond keep their order.
  const key = `${prefix}${String(now.getTime()).padStart(14, "0")}:${String(process.hrtime.bigint()).padStart(20, "0")}`;
  await deps.db.insert(kv).values({ key, value: step, updatedAt: now }).onConflictDoNothing();
  (BAD.has(stage) || "error" in fields ? log.warn : log.info)("signup step", { attempt, from, stage, ...fields });
  return true;
}

export type SignupStep = { at: string; attempt: string; owner: string; from: string; stage: string } & Record<string, unknown>;

/** Steps of the most recent attempts, newest attempt first, steps in order. */
export async function recentAttempts(db: Deps["db"], limit = 5): Promise<{ attempt: string; steps: SignupStep[] }[]> {
  const rows = await db.select().from(kv).where(like(kv.key, "signup_step:%"));
  const by = new Map<string, SignupStep[]>();
  for (const r of rows.sort((a, b) => a.key.localeCompare(b.key))) {
    const s = r.value as SignupStep;
    by.set(s.attempt, [...(by.get(s.attempt) ?? []), s]);
  }
  return [...by.entries()]
    .map(([attempt, steps]) => ({ attempt, steps }))
    .sort((a, b) => b.steps[0]!.at.localeCompare(a.steps[0]!.at))
    .slice(0, limit);
}

/** account_update events that are about a WABA's link to our app; anything else is just logged. */
const SIGNUP_EVENTS = new Set(["PARTNER_ADDED", "PARTNER_APP_INSTALLED"]);
/** account_update events an operator should hear about right away. */
const TROUBLE_EVENTS = new Set([
  "PARTNER_REMOVED",
  "PARTNER_APP_UNINSTALLED",
  "ACCOUNT_DELETED",
  "ACCOUNT_VIOLATION",
  "ACCOUNT_RESTRICTION",
  "DISABLED_UPDATE",
  "ACCOUNT_OFFBOARDED",
]);

export type AccountUpdate = { event: string; wabaId: string | null; ownerBusinessId: string | null; detail: Record<string, unknown> };

/**
 * Webhook field `account_update`: Meta's side of a signup (the WABA is shared
 * with our app) and account trouble (violations, removal). Idempotent.
 */
export async function recordAccountUpdate(deps: Deps, ev: AccountUpdate, rawId?: number) {
  const now = deps.now();
  log.info("meta account_update", { event: ev.event, wabaId: ev.wabaId, ownerBusinessId: ev.ownerBusinessId, ...ev.detail });
  if (ev.wabaId && SIGNUP_EVENTS.has(ev.event)) {
    await deps.db
      .insert(kv)
      .values({ key: `meta_signup:${ev.wabaId}:${ev.event}`, value: { at: now.toISOString(), event: ev.event, wabaId: ev.wabaId, ownerBusinessId: ev.ownerBusinessId }, updatedAt: now })
      .onConflictDoNothing();
  }
  if (TROUBLE_EVENTS.has(ev.event)) {
    await notifyOps(
      { ...deps, out: { prefix: `ops:account_update:${rawId ?? now.getTime()}:${ev.event}`, n: 0 } },
      "wa_account_update",
      `⚠️ Meta account_update ${ev.event} for WABA ${ev.wabaId ?? "?"}${Object.keys(ev.detail).length ? ` ${JSON.stringify(ev.detail).slice(0, 300)}` : ""}`,
      { event: ev.event, wabaId: ev.wabaId },
    );
  }
}

/** Meta finished its side (PARTNER_APP_INSTALLED) this long ago, but no signup:<id> row names the WABA. */
export const SIGNUP_STALL_MS = 10 * 60 * 1000;

/** WABAs Meta shared with us between 7 days and SIGNUP_STALL_MS ago that our server never finished. */
export async function stalledSignups(db: Deps["db"], now: Date): Promise<{ wabaId: string; at: string }[]> {
  const rows = await db
    .select()
    .from(kv)
    .where(
      and(
        like(kv.key, "meta_signup:%:PARTNER_APP_INSTALLED"),
        lt(kv.updatedAt, new Date(now.getTime() - SIGNUP_STALL_MS)),
        gte(kv.updatedAt, new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)),
      ),
    );
  const out: { wabaId: string; at: string }[] = [];
  for (const r of rows) {
    const v = r.value as { wabaId: string; at: string };
    const done = await db
      .select({ key: kv.key })
      .from(kv)
      .where(and(like(kv.key, "signup:%"), sql`${kv.value}->>'wabaId' = ${v.wabaId}`))
      .limit(1);
    if (!done.length) out.push({ wabaId: v.wabaId, at: v.at });
  }
  return out;
}
