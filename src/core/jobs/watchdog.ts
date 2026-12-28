import { and, count, eq, gte, lt, lte, max, min, or, inArray, sql } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import type { Q } from "../db/client";
import { inbox, kv, messages, outbox, rawWebhooks } from "../db/schema";
import type { Deps } from "../inbound/router";
import { log } from "../lib/log";
import { botOff, effectiveMode, notifyOps, notifyOwners } from "../wa/send";
import { modulesOf, type WatchdogTools } from "../module";
import { stalledSignups } from "../signup/trail";

export const BACKLOG_MS = 2 * 60 * 1000;
/** Coexistence: the Business app must be opened every 13 days; warn at 10 days without an echo. */
export const APP_IDLE_MS = 10 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Rows that are due but nobody has picked up for a while: the worker is stuck or down. */
export async function backlog(db: Q, now: Date) {
  const old = new Date(now.getTime() - BACKLOG_MS);
  const stuck = (t: typeof inbox | typeof outbox | typeof rawWebhooks) =>
    and(
      lt(t.createdAt, old),
      or(
        and(eq(t.status, "pending"), lte(t.nextAttemptAt, old)),
        and(eq(t.status, "processing"), lt(t.lockedUntil, old)),
      ),
    );
  const [i] = (await db.select({ n: count() }).from(inbox).where(stuck(inbox))) as [{ n: number }];
  const [o] = (await db.select({ n: count() }).from(outbox).where(stuck(outbox))) as [{ n: number }];
  // Webhook bodies not yet normalized are inbound backlog too.
  const [r] = (await db.select({ n: count() }).from(rawWebhooks).where(stuck(rawWebhooks))) as [{ n: number }];
  return { inbox: Number(i.n) + Number(r.n), outbox: Number(o.n) };
}

export async function lastInboundWebhookAt(db: Q): Promise<Date | null> {
  const [row] = await db.select({ at: max(rawWebhooks.receivedAt) }).from(rawWebhooks);
  return row?.at ? new Date(row.at) : null;
}

/** GET /health: everything an uptime monitor or `pnpm wa:check` wants in one call. Throws if the DB is down. */
export async function healthReport(deps: Deps) {
  await deps.db.execute(sql`select 1`);
  const depth = async (t: typeof inbox | typeof outbox | typeof rawWebhooks) =>
    Number(((await deps.db.select({ n: count() }).from(t).where(inArray(t.status, ["pending", "processing"]))) as [{ n: number }])[0].n);
  return {
    db: "ok",
    provider: deps.cfg.waProvider,
    mode: await effectiveMode(deps),
    botOff: await botOff(deps),
    lastInboundAt: (await lastInboundWebhookAt(deps.db))?.toISOString() ?? null,
    webhookDepth: await depth(rawWebhooks),
    inboxDepth: await depth(inbox),
    outboxDepth: await depth(outbox),
  };
}

/** True the first time `key` is seen; used to fire each alert once. */
async function firstTime(db: Q, key: string, now: Date): Promise<boolean> {
  const rows = await db.insert(kv).values({ key, value: now.toISOString(), updatedAt: now }).onConflictDoNothing().returning();
  return rows.length > 0;
}

/**
 * Checks that something should have happened by now. Each problem is logged
 * once as an ERROR tagged `alert=<name>` (Sentry turns that into an alert).
 * Core checks run first, then each module's. Returns the alerts fired on this run.
 */
export async function runWatchdog(deps: Deps): Promise<string[]> {
  const { db, cfg } = deps;
  const now = deps.now();
  const fired: string[] = [];
  const alert = async (name: string, key: string, message: string, fields: Record<string, unknown> = {}) => {
    if (!(await firstTime(db, `alert:${name}:${key}`, now))) return false;
    log.error(message, { alert: name, ...fields });
    fired.push(name);
    return true;
  };
  // Ops alerts also reach OPERATOR_NUMBERS on WhatsApp.
  const opsAlert = async (name: string, key: string, message: string, fields: Record<string, unknown> = {}) => {
    if (!(await firstTime(db, `alert:${name}:${key}`, now))) return false;
    await notifyOps({ ...deps, out: { prefix: `watchdog:${name}:${key}`, n: 0 } }, name, message, fields);
    fired.push(name);
    return true;
  };

  // Worker stuck or down.
  const b = await backlog(db, now);
  if (b.inbox || b.outbox) {
    const hour = formatInTimeZone(now, cfg.tz, "yyyy-MM-dd'T'HH");
    await alert("queue_backlog", hour, "messages waiting more than 2 minutes", b);
  }

  // Sends giving up: provider down, key revoked, balance, or many closed windows.
  const [{ n: failed }] = (await db
    .select({ n: count() })
    .from(outbox)
    .where(and(eq(outbox.status, "failed"), gte(outbox.createdAt, new Date(now.getTime() - HOUR_MS))))) as [{ n: number }];
  if (Number(failed) > cfg.sendFailThreshold) {
    const hour = formatInTimeZone(now, cfg.tz, "yyyy-MM-dd'T'HH");
    await opsAlert("send_failures", hour, `${failed} WhatsApp sends failed in the last hour (threshold ${cfg.sendFailThreshold}). See Sentry alert=send_dead / send_config.`, {
      failed: Number(failed),
    });
  }

  // Coexistence: no echo for 10 days means the owner may not have opened the Business app (13-day rule).
  if (cfg.coexistence) {
    const [e] = await db.select({ at: max(messages.createdAt) }).from(messages).where(eq(messages.source, "app"));
    const [first] = await db.select({ at: min(rawWebhooks.receivedAt) }).from(rawWebhooks);
    const ref = e?.at ?? first?.at ?? null;
    if (ref && now.getTime() - new Date(ref).getTime() > APP_IDLE_MS) {
      const key = new Date(ref).toISOString();
      if (await opsAlert("app_idle", key, "No messages from the WhatsApp Business app for 10 days; it must be opened every 13 days or the number disconnects."))
        await notifyOwners(
          { ...deps, out: { prefix: `watchdog:app_idle_owner:${key}`, n: 0 } },
          "📱 Please open the WhatsApp Business app on your phone today (and keep it opened at least once a week). If it stays closed for 13 days, WhatsApp disconnects the ordering bot.",
        );
    }
  }

  // Embedded Signup: Meta shared a WABA with our app, but our server never stored the token for it.
  for (const s of await stalledSignups(db, now))
    await opsAlert(
      "signup_incomplete",
      s.wabaId,
      `Meta connected WABA ${s.wabaId} to our app at ${s.at}, but our signup never finished (no token saved). Check pnpm wa:signup:status, then send a new signup link. History sync must run within 24 h of signup.`,
      { wabaId: s.wabaId },
    );

  const tools: WatchdogTools = { alert, opsAlert, firstTime: (key) => firstTime(db, key, now), fired };
  for (const m of modulesOf(cfg)) await m.watchdog?.(deps, tools);
  return fired;
}
