import { eq, like } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { outbox } from "../../core/db/schema";
import { normalizePhone } from "../../core/lib/phone";
import { rateLimiter } from "../../core/lib/rateLimit";
import { secretEquals } from "../../core/wa/signature";
import { MAX_REPLY_CHARS } from "./client";
import type { Deps } from "./ctx";
import { optedOut, paused } from "./customer";
import { sendReply } from "./lane";
import { brainEvents } from "./schema";

const Body = z.object({
  /** The event being answered; gives the recipient. */
  event_id: z.string().max(300).optional(),
  to: z.string().optional(),
  text: z.string().trim().min(1).max(MAX_REPLY_CHARS),
});

/** POST /v1/messages: the brain sends a message, now or later. Same window, mode and opt-out rules as everything else. */
export function registerBrainApi(app: Hono, deps: Deps) {
  const key = deps.cfg.brain.apiKey;
  if (!key) return;
  const limit = rateLimiter(120, 60_000);

  app.post("/v1/messages", async (c) => {
    if (!secretEquals(c.req.header("authorization")?.replace(/^Bearer\s+/i, ""), key)) return c.json({ error: "unauthorized" }, 401);
    if (!limit.hit("api", deps.now())) return c.json({ error: "rate_limited" }, 429);
    const idem = c.req.header("idempotency-key")?.trim();
    if (!idem || !/^[\w.:=+/-]{1,200}$/.test(idem)) return c.json({ error: "idempotency_key_required" }, 400);
    const p = Body.safeParse(await c.req.json().catch(() => null));
    if (!p.success || (!p.data.event_id && !p.data.to)) return c.json({ error: "bad_request", detail: "needs text, and event_id or to" }, 400);

    const [ev] = p.data.event_id ? await deps.db.select().from(brainEvents).where(eq(brainEvents.eventId, p.data.event_id)) : [];
    if (p.data.event_id && !ev) return c.json({ error: "unknown_event" }, 404);
    const to = p.data.to ? normalizePhone(p.data.to) : ev!.phone;
    if (!to || (ev && ev.phone !== to)) return c.json({ error: "bad_recipient" }, 400);

    const prefix = `brain_api:${idem}`;
    // `_` and `%` are wildcards in LIKE; the exact-prefix check below settles it.
    const rows = async () => (await deps.db.select({ k: outbox.idemKey, to: outbox.to, status: outbox.status }).from(outbox).where(like(outbox.idemKey, `${prefix}:%`))).filter((r) => r.k.startsWith(`${prefix}:`) && /^\d+$/.test(r.k.slice(prefix.length + 1)));
    const before = await rows();
    if (before.length) return before[0]!.to === to ? c.json({ status: "duplicate" }) : c.json({ error: "idempotency_key_reused" }, 409);

    if (await optedOut(deps, to)) return c.json({ error: "opted_out" }, 409);
    if (await paused(deps, to)) return c.json({ error: "person_in_chat" }, 409);
    if (!(await sendReply({ ...deps, out: { prefix, n: 0 } }, to, p.data.text, prefix))) return c.json({ error: "window_closed" }, 409);
    if (ev) await deps.db.update(brainEvents).set({ answeredAt: deps.now() }).where(eq(brainEvents.id, ev.id));
    // suppressed = recorded but not sent: BOT_MODE=shadow/assist, or BOT OFF.
    return c.json({ status: (await rows())[0]?.status === "suppressed" ? "suppressed" : "queued" }, 202);
  });
}
