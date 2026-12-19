import { eq } from "drizzle-orm";
import { inbox, messages, outbox, rawWebhooks, type InboxRow, type OutboxRow, type RawWebhookRow } from "../db/schema";
import { handleInbound, inboundFailed, processWebhook, type Deps } from "../inbound/router";
import { errFields, log } from "../lib/log";
import { WaSendError } from "../wa/client";
import { claimInbox, claimOutbox, claimRawWebhooks } from "./queue";
import { runWatchdog } from "./watchdog";
import { modulesOf, type Lane, type Periodic as ModulePeriodic } from "../module";

/** Delay before attempt n+1, indexed by attempts so far. Past the end: give up. */
export const INBOX_BACKOFF_MS = [5_000, 30_000];
export const OUTBOX_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000, 180_000];
export const RAW_BACKOFF_MS = [5_000, 30_000, 120_000];

export const WATCHDOG_MS = 60_000;

export type WorkerOptions = { concurrency?: number; pollMs?: number };

/** Background chores run from the worker loop (not from tick/drain). */
type Periodic = ModulePeriodic & { last: number };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 1000);

/**
 * Drains the inbox (customer messages) and outbox (replies) in-process.
 * Everything it needs is in Postgres, so a restart or crash loses nothing:
 * unfinished rows are picked up again once their lease expires.
 */
export function createWorker(deps: Deps, opts: WorkerOptions = {}) {
  const concurrency = opts.concurrency ?? 5;
  const pollMs = opts.pollMs ?? 1000;
  let running = false;
  let loops: Promise<void>[] = [];
  /** One per running loop: wakes it from its idle wait. */
  const wakers = new Set<() => void>();

  const periodic: Periodic[] = [];
  const kick = () => {
    for (const w of wakers) w();
  };
  const d: Deps = { ...deps, kick };
  periodic.push({ name: "watchdog", everyMs: WATCHDOG_MS, run: async () => void (await runWatchdog(d)), last: 0 });
  for (const m of modulesOf(d.cfg)) for (const p of m.periodic?.(d) ?? []) periodic.push({ ...p, last: 0 });
  const lanes: Lane[] = modulesOf(d.cfg).flatMap((m) => m.lanes?.(d) ?? []);

  async function runPeriodic() {
    const t = Date.now();
    for (const p of periodic) {
      if (t - p.last < p.everyMs) continue;
      p.last = t;
      await p.run().catch((e) => log.error("periodic task failed", { task: p.name, ...errFields(e) }));
    }
  }

  async function rawRow(row: RawWebhookRow) {
    try {
      await processWebhook(d, row);
      await d.db.update(rawWebhooks).set({ status: "done", lockedUntil: null }).where(eq(rawWebhooks.id, row.id));
    } catch (e) {
      const delay = RAW_BACKOFF_MS[row.attempts - 1];
      if (delay !== undefined) {
        log.warn("webhook processing failed, will retry", { rawId: row.id, attempt: row.attempts, ...errFields(e) });
        await d.db
          .update(rawWebhooks)
          .set({ status: "pending", lockedUntil: null, lastError: errText(e), nextAttemptAt: new Date(d.now().getTime() + delay) })
          .where(eq(rawWebhooks.id, row.id));
        return;
      }
      // The body stays in raw_webhooks; `pnpm wa:sync --from-db` or a reset to pending replays it.
      log.error("webhook processing dead-lettered", { alert: "webhook_dead", rawId: row.id, attempts: row.attempts, ...errFields(e) });
      await d.db.update(rawWebhooks).set({ status: "failed", lockedUntil: null, lastError: errText(e) }).where(eq(rawWebhooks.id, row.id));
    }
  }

  async function inboxRow(row: InboxRow) {
    try {
      await handleInbound(d, row);
      await d.db.update(inbox).set({ status: "done", lockedUntil: null }).where(eq(inbox.id, row.id));
    } catch (e) {
      const delay = INBOX_BACKOFF_MS[row.attempts - 1];
      if (delay !== undefined) {
        log.warn("inbound failed, will retry", { id: row.waMessageId, phone: row.phone, attempt: row.attempts, ...errFields(e) });
        await d.db
          .update(inbox)
          .set({ status: "pending", lockedUntil: null, lastError: errText(e), nextAttemptAt: new Date(d.now().getTime() + delay) })
          .where(eq(inbox.id, row.id));
        return;
      }
      log.error("inbound dead-lettered", { alert: "inbound_dead", id: row.waMessageId, phone: row.phone, attempts: row.attempts, ...errFields(e) });
      await d.db.update(inbox).set({ status: "failed", lockedUntil: null, lastError: errText(e) }).where(eq(inbox.id, row.id));
      await inboundFailed(d, row, e).catch((e2) => log.error("failure notice not queued", errFields(e2)));
    }
  }

  async function outboxRow(row: OutboxRow) {
    let waId: string;
    try {
      waId = await d.wa.send(row.payload);
    } catch (e) {
      // Network errors (fetch TypeError) are worth retrying; Graph 4xx mostly aren't.
      const retryable = e instanceof WaSendError ? e.retryable : true;
      const delay = retryable ? OUTBOX_BACKOFF_MS[row.attempts - 1] : undefined;
      if (delay !== undefined) {
        log.warn("send failed, will retry", { to: row.to, key: row.idemKey, attempt: row.attempts, ...errFields(e) });
        await d.db
          .update(outbox)
          .set({ status: "pending", lockedUntil: null, lastError: errText(e), nextAttemptAt: new Date(d.now().getTime() + delay) })
          .where(eq(outbox.id, row.id));
      } else {
        const alert = e instanceof WaSendError && e.kind === "config" ? "send_config" : "send_dead";
        log.error("send dead-lettered", { alert, to: row.to, key: row.idemKey, attempts: row.attempts, retryable, ...errFields(e) });
        await d.db.update(outbox).set({ status: "failed", lockedUntil: null, lastError: errText(e) }).where(eq(outbox.id, row.id));
      }
      return;
    }
    const now = d.now();
    await d.db
      .update(outbox)
      .set({ status: "done", lockedUntil: null, waMessageId: waId, sentAt: now })
      .where(eq(outbox.id, row.id));
    const msg = row.payload;
    await d.db
      .insert(messages)
      .values({ waMessageId: waId, phone: msg.to, direction: "out", type: msg.kind, body: msg.body, raw: msg, source: "bot", createdAt: now })
      .onConflictDoNothing();
  }

  /** One round: claim and process what's due. Returns how many rows it handled. */
  async function tick(): Promise<number> {
    // Webhook bodies first, one at a time in arrival order, so the inbox sees messages in order.
    const raws = await claimRawWebhooks(d.db, d.now(), concurrency);
    for (const r of raws) await rawRow(r);
    const now = d.now();
    const ins = await claimInbox(d.db, now, concurrency);
    await Promise.all(ins.map(inboxRow));
    const outs = await claimOutbox(d.db, d.now(), concurrency);
    await Promise.all(outs.map(outboxRow));
    return raws.length + ins.length + outs.length;
  }

  /** Normalize stored webhook bodies only, leaving inbox/outbox alone (tests). */
  async function ingest() {
    let raws;
    while ((raws = await claimRawWebhooks(d.db, d.now(), concurrency)).length) for (const r of raws) await rawRow(r);
  }

  /** Process until nothing is due (tests, simulator). */
  async function drain() {
    for (;;) {
      let n = await tick();
      for (const l of lanes) {
        n += await l.tick();
        await l.idle();
      }
      if (n === 0) return;
    }
  }

  /** Run `round` until stopped: again at once while there's work, else after a kick or `pollMs`. */
  async function runLoop(round: () => Promise<number>) {
    let kicked = false;
    let wake: (() => void) | null = null;
    const waker = () => {
      kicked = true;
      wake?.();
    };
    wakers.add(waker);
    while (running) {
      kicked = false;
      const n = await round();
      if (n === 0 && running && !kicked)
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, pollMs);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
      wake = null;
    }
    wakers.delete(waker);
  }

  const safely = (name: string, tick: () => Promise<number>) => async () => {
    try {
      return await tick();
    } catch (e) {
      log.error(`${name} tick failed`, errFields(e));
      return 0;
    }
  };

  function start() {
    if (running) return;
    running = true;
    const main = safely("worker", tick);
    loops = [
      runLoop(async () => {
        const n = await main();
        await runPeriodic();
        return n;
      }),
      ...lanes.map((l) => runLoop(safely(l.name, l.tick))),
    ];
  }

  /** Stop claiming new rows and wait for in-flight work to finish. */
  async function stop() {
    running = false;
    kick();
    for (const l of lanes) l.stop();
    await Promise.all([...loops, ...lanes.map((l) => l.idle())]);
  }

  return { tick, drain, ingest, start, stop, kick, periodicNames: () => periodic.map((p) => p.name) };
}

export type Worker = ReturnType<typeof createWorker>;
