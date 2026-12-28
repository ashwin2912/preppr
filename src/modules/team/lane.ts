import { and, count, eq, lt } from "drizzle-orm";
import type { inbox } from "../../core/db/schema";
import { claimRows } from "../../core/jobs/queue";
import { errFields, log } from "../../core/lib/log";
import type { Lane } from "../../core/module";
import { BODY_MAX } from "../../core/wa/client";
import { groupIdOf } from "../../core/wa/groups";
import { send, splitText } from "../../core/wa/send";
import { BrainError, makeBrain, type BusinessBrain, type TeamEvent } from "./brain";
import type { Ctx, Deps } from "./ctx";
import { teamEvents, type TeamEventRow } from "./schema";

const LOCK = 7_403_001;
const CONCURRENCY = 5;
/** Delay before attempt n+1. Past the end: give up. */
export const TEAM_BACKOFF_MS = [3_000, 15_000, 60_000, 5 * 60_000];

export function toEvent(row: TeamEventRow, business: string): TeamEvent {
  const group = groupIdOf(row.chat);
  return {
    id: row.eventId,
    business: row.business || business,
    kind: row.kind,
    command: row.command,
    chat: group ? { type: "group", id: group } : { type: "direct", id: row.chat },
    sender: { phone: row.senderPhone, userId: row.senderUserId, name: row.senderName, role: row.role },
    message: { id: row.waMessageId, type: row.type, text: row.text },
    at: row.saidAt.toISOString(),
  };
}

/** Post the brain's replies in the chat it came from. False = that chat's 24 h window closed. */
async function postReplies(deps: Deps, row: TeamEventRow, replies: string[]): Promise<boolean> {
  const ctx: Ctx = { ...deps, out: { prefix: `team:${row.eventId}`, n: 0 } };
  for (const [i, text] of replies.entries())
    for (const [j, chunk] of splitText(text, BODY_MAX - 96).entries()) if (!(await send(ctx, { kind: "text", to: row.chat, body: chunk }, `team:${row.eventId}:${i}:${j}`))) return false;
  return true;
}

/** Nobody answered. A command gets an honest "not saved"; a plain message only raises the alert. */
async function giveUp(deps: Deps, row: TeamEventRow, reason: string) {
  log.error("business brain never took a team message", { alert: "team_brain_failed", event: row.eventId, kind: row.kind, attempts: row.attempts, error: reason });
  await deps.db.update(teamEvents).set({ status: "failed", lockedUntil: null, lastError: reason }).where(eq(teamEvents.id, row.id));
  if (row.kind !== "command") return;
  const what = row.command === "remember" || row.command === "decision" ? "That wasn't saved" : "I can't answer that";
  await postReplies(deps, row, [`Sorry, the team brain isn't reachable right now. ${what}. Please try again in a few minutes.`]);
}

/** Hands queued team messages to the business brain: in order per chat, chats side by side. */
export function teamLane(deps: Deps, brain: BusinessBrain = makeBrain(deps.cfg.team.brain.kind, deps.cfg.team.brain, deps.now)): Lane {
  const inFlight = new Set<Promise<void>>();
  const abort = new AbortController();

  async function run(row: TeamEventRow) {
    const started = performance.now();
    try {
      const { replies } = await brain.deliver(toEvent(row, deps.cfg.team.business), abort.signal);
      const latencyMs = Math.round(performance.now() - started);
      const posted = replies.length ? await postReplies(deps, row, replies) : true;
      await deps.db
        .update(teamEvents)
        .set({ status: "done", lockedUntil: null, deliveredAt: deps.now(), latencyMs, replies: replies.length, lastError: posted ? null : "24 h window closed before the answer" })
        .where(eq(teamEvents.id, row.id));
    } catch (e) {
      if (abort.signal.aborted) {
        // Shutting down: not the brain's fault, so not an attempt.
        await deps.db
          .update(teamEvents)
          .set({ status: "pending", lockedUntil: null, attempts: row.attempts - 1 })
          .where(eq(teamEvents.id, row.id));
        return;
      }
      const reason = e instanceof Error ? e.message.slice(0, 500) : "error";
      const delay = !(e instanceof BrainError) || e.retryable ? TEAM_BACKOFF_MS[row.attempts - 1] : undefined;
      if (delay === undefined) return giveUp(deps, row, reason);
      log.warn("business brain failed, will retry", { event: row.eventId, attempt: row.attempts, error: reason });
      await deps.db
        .update(teamEvents)
        .set({ status: "pending", lockedUntil: null, lastError: reason, nextAttemptAt: new Date(deps.now().getTime() + delay) })
        .where(eq(teamEvents.id, row.id));
    }
  }

  return {
    name: "team_brain",
    async tick() {
      const free = CONCURRENCY - inFlight.size;
      if (free <= 0 || abort.signal.aborted) return 0;
      const q = { name: "team_events", lock: LOCK, key: "chat", leaseMs: deps.cfg.team.brain.timeoutMs + 60_000 };
      const rows = (await claimRows(deps.db, teamEvents as unknown as typeof inbox, q, deps.now(), free)) as unknown as TeamEventRow[];
      for (const row of rows) {
        const p: Promise<void> = run(row)
          // The lease runs out and the row is picked up again.
          .catch((e) => log.error("team event failed", { event: row.eventId, ...errFields(e) }))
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

/** Messages waiting more than 15 minutes for the brain. */
export async function backlog(deps: Deps): Promise<number> {
  const old = new Date(deps.now().getTime() - 15 * 60_000);
  const [{ n }] = (await deps.db
    .select({ n: count() })
    .from(teamEvents)
    .where(and(eq(teamEvents.status, "pending"), lt(teamEvents.createdAt, old)))) as [{ n: number }];
  return Number(n);
}
