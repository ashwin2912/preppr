import { and, eq, isNotNull, isNull, lt } from "drizzle-orm";
import type { inbox } from "../../core/db/schema";
import { claimRows } from "../../core/jobs/queue";
import { errFields, log } from "../../core/lib/log";
import type { Lane } from "../../core/module";
import { BODY_MAX } from "../../core/wa/client";
import { botOff, notifyOwners, send, sendText, splitText } from "../../core/wa/send";
import { askBrain, BrainError } from "./client";
import type { Ctx, Deps } from "./ctx";
import { optedOut, paused } from "./customer";
import { brainEvents, type BrainEvent } from "./schema";

const LOCK = 7_402_001;
const CONCURRENCY = 5;
/** Delay before attempt n+1. Past the end: give up and tell the customer and the owner. */
export const BRAIN_BACKOFF_MS = [3_000, 15_000];
/** A brain that said "later" gets this long. */
export const LATE_MS = 10 * 60 * 1000;

/** Queue one reply, split to WhatsApp's limit. False = the 24 h window is closed, nothing queued. */
export async function sendReply(ctx: Ctx, to: string, body: string, key: string): Promise<boolean> {
  for (const [i, chunk] of splitText(body, BODY_MAX - 96).entries()) if (!(await send(ctx, { kind: "text", to, body: chunk }, `${key}:${i}`))) return false;
  return true;
}

/** Nobody answered: say so to the customer, and give the owner the message. */
async function giveUp(deps: Deps, ev: BrainEvent, reason: string) {
  log.error("brain gave no answer", { alert: "brain_failed", event: ev.eventId, attempts: ev.attempts, error: reason });
  const ctx: Ctx = { ...deps, out: { prefix: `brain:${ev.eventId}:failed`, n: 0 } };
  await deps.db.update(brainEvents).set({ status: "failed", lockedUntil: null, lastError: reason }).where(eq(brainEvents.id, ev.id));
  await sendText(ctx, ev.phone, "Sorry, I can't answer that right now. I've passed it on and someone will get back to you.");
  await notifyOwners(ctx, `⚠️ The assistant couldn't answer ${ev.name ?? "a customer"} (${ev.phone}):\n"${ev.text.slice(0, 500)}"\nPlease reply to them.`);
}

/** Calls the brain for queued messages: in order per customer, customers side by side. */
export function brainLane(deps: Deps): Lane {
  const b = deps.cfg.brain;
  const inFlight = new Set<Promise<void>>();
  /** Set once, at shutdown: no new calls after it. */
  const abort = new AbortController();

  async function run(ev: BrainEvent) {
    const done = (set: Partial<typeof brainEvents.$inferInsert> = {}) => deps.db.update(brainEvents).set({ status: "done", lockedUntil: null, ...set }).where(eq(brainEvents.id, ev.id));
    const silenced = async () => (await botOff(deps)) || (await optedOut(deps, ev.phone)) || (await paused(deps, ev.phone));
    // Things may have changed since it was queued, and again while the brain was thinking.
    if (await silenced()) return void (await done({ lastError: "silenced" }));
    const started = performance.now();
    try {
      const a = await askBrain(b, ev, deps.now(), abort.signal);
      const latencyMs = Math.round(performance.now() - started);
      if (a.kind === "later") {
        // Its answer may have arrived before this response did; answered_at is left alone.
        await done({ acceptedAt: deps.now(), latencyMs });
        return;
      }
      if (await silenced()) return void (await done({ lastError: "silenced", latencyMs }));
      const ctx: Ctx = { ...deps, out: { prefix: `brain:${ev.eventId}`, n: 0 } };
      for (const [i, text] of a.texts.entries()) if (!(await sendReply(ctx, ev.phone, text, `brain:${ev.eventId}:${i}`))) throw new BrainError("24 h window closed before the answer", false);
      await done({ answeredAt: deps.now(), latencyMs, promptTokens: a.promptTokens, completionTokens: a.completionTokens });
    } catch (e) {
      if (abort.signal.aborted) {
        // Shutting down: not the brain's fault, so not an attempt.
        await deps.db
          .update(brainEvents)
          .set({ status: "pending", lockedUntil: null, attempts: ev.attempts - 1 })
          .where(eq(brainEvents.id, ev.id));
        return;
      }
      const reason = e instanceof Error ? e.message.slice(0, 500) : "error";
      const delay = !(e instanceof BrainError) || e.retryable ? BRAIN_BACKOFF_MS[ev.attempts - 1] : undefined;
      if (delay === undefined) return giveUp(deps, ev, reason);
      log.warn("brain failed, will retry", { event: ev.eventId, attempt: ev.attempts, error: reason });
      await deps.db
        .update(brainEvents)
        .set({ status: "pending", lockedUntil: null, lastError: reason, nextAttemptAt: new Date(deps.now().getTime() + delay) })
        .where(eq(brainEvents.id, ev.id));
    }
  }

  return {
    name: "brain",
    async tick() {
      const free = CONCURRENCY - inFlight.size;
      if (free <= 0 || abort.signal.aborted) return 0;
      const q = { name: "brain_events", lock: LOCK, key: "phone", leaseMs: b.timeoutMs + 60_000 };
      const rows = (await claimRows(deps.db, brainEvents as unknown as typeof inbox, q, deps.now(), free)) as unknown as BrainEvent[];
      for (const ev of rows) {
        const p: Promise<void> = run(ev)
          // The lease runs out and the row is picked up again.
          .catch((e) => log.error("brain event failed", { event: ev.eventId, ...errFields(e) }))
          .finally(() => {
            inFlight.delete(p);
            deps.kick?.();
          });
        inFlight.add(p);
      }
      return rows.length;
    },
    async idle() {
      while (inFlight.size) await Promise.all(inFlight);
    },
    stop() {
      abort.abort();
    },
  };
}

/** Brains that said "later" and never came back: handle those like any other failure. */
export async function expireLate(deps: Deps): Promise<number> {
  const rows = await deps.db
    .select()
    .from(brainEvents)
    .where(and(eq(brainEvents.status, "done"), isNotNull(brainEvents.acceptedAt), isNull(brainEvents.answeredAt), lt(brainEvents.acceptedAt, new Date(deps.now().getTime() - LATE_MS))));
  for (const ev of rows) await giveUp(deps, ev, "accepted, but no reply within 10 minutes");
  return rows.length;
}
