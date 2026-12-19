import { and, asc, count, eq, gte, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { createApp } from "../core/app";
import { closeDb, connectPostgres, type DB } from "../core/db/client";
import { storeWebhook, type Deps } from "../core/inbound/router";
import { errFields, log, withLogFields } from "../core/lib/log";
import { privacyHtml, staticPageHeaders } from "../core/signup/privacy";
import type { WaClient } from "../core/wa/client";
import { DryRunWaClient } from "../core/wa/client";
import { dedupeKey } from "../core/wa/normalize";
import { createProvider } from "../core/wa/provider";
import { secretEquals, verifySignature } from "../core/wa/signature";
import { WINDOW_MS } from "../core/wa/send";
import { loadConfig, type AppConfig } from "../modules";
import { moduleServices } from "../modules/services";
import { businessEnv, databaseId, listBusinesses } from "./registry";
import { heldWebhooks, type Business } from "./schema";
import type { HostConfig } from "./settings";
import { splitWebhook, type Part } from "./webhook";

/** How often the host looks for added, changed, paused or failed businesses. */
export const SYNC_MS = 30_000;
const POOL = 4;

type Running = { business: Business; deps: Deps; app: Hono; worker: ReturnType<typeof createApp>["worker"]; hosts: string[]; databaseId: string; ownApp: boolean };

export type HostOptions = {
  now?: () => Date;
  /** Tests: databases, WhatsApp clients and kitchen parsers without the network. */
  connect?: (url: string) => Promise<DB>;
  wa?: (cfg: AppConfig) => WaClient;
  services?: typeof moduleServices;
  /** Tests drain workers themselves. */
  startWorkers?: boolean;
};

/**
 * Runs one app per business in this process, each with its own database,
 * settings and worker, and hands every webhook to the business whose number it's about.
 */
export function createHost(cfg: HostConfig, control: DB, env: NodeJS.ProcessEnv, opts: HostOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const connect = opts.connect ?? ((url: string) => connectPostgres(url, true, { max: POOL, connectTimeoutMs: 15_000 }));
  const running = new Map<string, Running>();
  /** Why a business isn't running, and for which version of its settings (so each problem is alerted once). */
  const failed = new Map<string, { version: number; error: string }>();
  const inScope = <T>(slug: string, fn: () => T) => withLogFields({ business: slug }, fn);

  async function startOne(b: Business): Promise<void> {
    let db: DB | null = null;
    try {
      const own = businessEnv(b, cfg, env);
      const c = loadConfig(own as unknown as NodeJS.ProcessEnv);
      if (c.waProvider === "meta" && !c.waPhoneNumberId && !c.waDryRun) throw new Error("WA_PHONE_NUMBER_ID is not set");
      const dbId = databaseId(c.databaseUrl!);
      if (dbId === databaseId(cfg.CONTROL_DATABASE_URL)) throw new Error("DATABASE_URL is the control database; each business needs its own");
      const hosts = [...new Set([`${b.slug}.${cfg.HOST_DOMAIN}`, new URL(c.publicUrl!).hostname.toLowerCase()])];
      if (hosts.includes(cfg.HOST_DOMAIN)) throw new Error("PUBLIC_URL is the shared domain; leave it unset or use the business's own");
      for (const r of claimed.values()) {
        if (r.slug === b.slug) continue;
        if (r.databaseId === dbId) throw new Error(`DATABASE_URL is the same database as ${r.slug}'s; each business needs its own`);
        if (r.hosts.some((h) => hosts.includes(h))) throw new Error(`PUBLIC_URL is already used by ${r.slug}`);
      }
      claimed.set(b.slug, { slug: b.slug, databaseId: dbId, hosts });
      const { llm, sheets, parser } = (opts.services ?? moduleServices)(c, own as unknown as NodeJS.ProcessEnv);
      db = await connect(c.databaseUrl!);
      const wa = opts.wa?.(c) ?? (c.waDryRun ? new DryRunWaClient() : createProvider(c));
      const deps = { db, wa, llm, sheets, cfg: c, now };
      const { app, worker } = createApp(deps, opts.startWorkers === false ? { concurrency: 1 } : undefined);
      running.set(b.slug, { business: b, deps, app, worker, hosts, databaseId: dbId, ownApp: c.waProvider !== "meta" || !!b.secrets.WA_APP_SECRET });
      failed.delete(b.slug);
      if (opts.startWorkers !== false) worker.start();
      log.info("business started", { provider: c.waProvider, mode: c.botMode, dryRun: c.waDryRun, modules: c.modules.map((m) => m.name), parser });
    } catch (e) {
      claimed.delete(b.slug);
      if (db) await closeDb(db).catch(() => {});
      const error = e instanceof Error ? e.message : String(e);
      const version = b.updatedAt.getTime();
      const last = failed.get(b.slug);
      if (last?.version !== version || last.error !== error) log.error("business failed to start", { alert: "business_down", ...errFields(e) });
      failed.set(b.slug, { version, error });
    }
  }
  /** Databases and hostnames taken, including by businesses still starting. */
  const claimed = new Map<string, { slug: string; databaseId: string; hosts: string[] }>();

  async function stopOne(slug: string): Promise<void> {
    const r = running.get(slug);
    if (!r) return;
    // First out of the map, so webhooks are held rather than stored into a closing database.
    running.delete(slug);
    if (opts.startWorkers !== false) await r.worker.stop();
    await closeDb(r.deps.db).catch((e) => log.warn("database did not close", errFields(e)));
    claimed.delete(slug);
    log.info("business stopped");
  }

  async function syncOnce(): Promise<void> {
    const rows = await listBusinesses(control);
    const known = new Map(rows.map((b) => [b.slug, b]));
    for (const slug of failed.keys()) if (known.get(slug)?.status !== "active") failed.delete(slug);
    const stale = [...running.values()].filter((r) => {
      const b = known.get(r.business.slug);
      return !b || b.status !== "active" || b.updatedAt.getTime() !== r.business.updatedAt.getTime();
    });
    await Promise.all(stale.map((r) => inScope(r.business.slug, () => stopOne(r.business.slug))));
    // Side by side: one slow database doesn't hold up the others.
    await Promise.all(rows.filter((b) => b.status === "active" && !running.has(b.slug)).map((b) => inScope(b.slug, () => startOne(b))));
    for (const r of [...running.values()]) await inScope(r.business.slug, () => deliverHeld(r)).catch((e) => log.error("held webhooks not delivered", { business: r.business.slug, ...errFields(e) }));
  }

  let syncing: Promise<void> | null = null;
  /** Make what runs match the control database. Calls never overlap. */
  const sync = () => (syncing ??= syncOnce().finally(() => (syncing = null)));

  /** Webhooks that came while it wasn't running. Older than the reply window: left for a person. */
  async function deliverHeld(r: Running): Promise<void> {
    const id = r.business.phoneNumberId;
    if (!id) return;
    const rows = await control
      .select()
      .from(heldWebhooks)
      .where(and(eq(heldWebhooks.phoneNumberId, id), isNull(heldWebhooks.deliveredAt), gte(heldWebhooks.receivedAt, new Date(now().getTime() - WINDOW_MS))))
      .orderBy(asc(heldWebhooks.id));
    for (const h of rows) {
      await storeWebhook(r.deps, h.raw, JSON.parse(h.raw), h.receivedAt);
      await control.update(heldWebhooks).set({ deliveredAt: now() }).where(eq(heldWebhooks.id, h.id));
    }
    if (rows.length) {
      log.info("held webhooks delivered", { n: rows.length });
      r.worker.kick();
    }
  }

  async function deliver(part: Part, rows: () => Promise<Business[]>): Promise<void> {
    const matches = (b: Business) => (part.phoneNumberId ? b.phoneNumberId === part.phoneNumberId : !!part.wabaId && b.wabaId === part.wabaId);
    // An account with several numbers: no way to tell whose it is, so it's held.
    const live = [...running.values()].filter((r) => matches(r.business));
    if (live.length === 1) {
      const r = live[0]!;
      await inScope(r.business.slug, async () => {
        if (await storeWebhook(r.deps, part.raw, part.body)) r.worker.kick();
      });
      return;
    }
    const owner = (await rows()).filter(matches);
    const reason = owner.length ? "not_running" : "unknown_number";
    const held = await control
      .insert(heldWebhooks)
      .values({ dedupeKey: dedupeKey(part.body, part.raw), phoneNumberId: part.phoneNumberId, wabaId: part.wabaId, reason, raw: part.raw, receivedAt: now() })
      .onConflictDoNothing()
      .returning({ id: heldWebhooks.id });
    if (held.length && reason === "unknown_number") log.error("webhook for a number no business has", { alert: "webhook_unknown_number", heldId: held[0]!.id, phoneNumberId: part.phoneNumberId, wabaId: part.wabaId });
    else if (held.length) log.warn("webhook held", { heldId: held[0]!.id, business: owner[0]!.slug });
  }

  /** The shared Meta app's webhook: every business, one URL. */
  async function receive(c: Context) {
    const raw = await c.req.text();
    const sig = c.req.header("x-hub-signature-256");
    if (!verifySignature(raw, sig, cfg.WA_APP_SECRET) && !(cfg.ES_APP_SECRET && verifySignature(raw, sig, cfg.ES_APP_SECRET))) {
      log.error("webhook rejected: bad signature or secret", { alert: "webhook_auth_rejected", provider: "meta" });
      return c.text("unauthorized", 401);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("bad json", 400);
    }
    let list: Promise<Business[]> | null = null;
    const rows = () => (list ??= listBusinesses(control));
    const results = await Promise.allSettled(splitWebhook(raw, body).map((p) => deliver(p, rows)));
    const bad = results.filter((r) => r.status === "rejected");
    for (const r of bad) log.error("webhook store failed", errFields(r.reason));
    // Meta sends the whole body again; the parts already stored dedupe.
    return bad.length ? c.text("try again", 500) : c.text("ok");
  }

  const shared = new Hono();
  shared.get("/healthz", (c) => c.text("ok"));
  // Counts only: the list of customers is nobody's business. Each business has its own /health.
  shared.get("/health", async (c) => {
    try {
      const [{ n }] = (await control.select({ n: count() }).from(heldWebhooks).where(isNull(heldWebhooks.deliveredAt))) as [{ n: number }];
      const ok = failed.size === 0;
      return c.json({ ok, db: "ok", running: running.size, failed: failed.size, heldWebhooks: Number(n) }, ok ? 200 : 503);
    } catch (e) {
      log.error("health failed", errFields(e));
      return c.json({ ok: false, db: "error" }, 503);
    }
  });
  for (const path of ["/webhook", "/webhooks/whatsapp"]) {
    shared.get(path, (c) => {
      const challenge = c.req.query("hub.challenge");
      return c.req.query("hub.mode") === "subscribe" && secretEquals(c.req.query("hub.verify_token"), cfg.WA_VERIFY_TOKEN) && challenge ? c.text(challenge) : c.text("forbidden", 403);
    });
    shared.post(path, receive);
  }
  shared.get("/privacy", (c) => {
    staticPageHeaders(c);
    return c.html(privacyHtml(cfg.PRIVACY_OPERATOR, cfg.PRIVACY_EMAIL));
  });
  shared.get("/data-deletion", (c) => c.redirect("/privacy#deletion", 302));

  /** By hostname: a business's own pages, or the shared routes on every other name. */
  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const host = (req.headers.get("host") ?? url.host).toLowerCase().replace(/:\d+$/, "");
    const r = [...running.values()].find((x) => x.hosts.includes(host));
    if (r) {
      // On the shared Meta app, a delivery may be about any business, whichever hostname it was sent to.
      const hook = req.method === "POST" && (url.pathname === "/webhook" || url.pathname === "/webhooks/whatsapp");
      if (hook && !r.ownApp) return shared.fetch(req);
      return inScope(r.business.slug, async () => r.app.fetch(req));
    }
    // A provider that gets a 5xx delivers again; a 404 could make it give up.
    if (host.endsWith(`.${cfg.HOST_DOMAIN}`)) return new Response("not available", { status: 503, headers: { "retry-after": "60" } });
    return shared.fetch(req);
  }

  let timer: NodeJS.Timeout | null = null;
  async function start(): Promise<void> {
    await sync();
    timer = setInterval(() => void sync().catch((e) => log.error("business sync failed", { alert: "host_sync", ...errFields(e) })), SYNC_MS);
  }
  async function stop(): Promise<void> {
    if (timer) clearInterval(timer);
    await syncing?.catch(() => {});
    await Promise.all([...running.keys()].map((slug) => inScope(slug, () => stopOne(slug))));
    await closeDb(control).catch(() => {});
  }

  return { fetch, sync, start, stop, running, failed };
}

export type Host = ReturnType<typeof createHost>;
