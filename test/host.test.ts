import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { connectPglite, type DB } from "../src/core/db/client";
import { inbox, rawWebhooks } from "../src/core/db/schema";
import { setErrorSink } from "../src/core/lib/log";
import { DryRunWaClient } from "../src/core/wa/client";
import { botOff, windowOpen } from "../src/core/wa/send";
import { sign } from "../src/core/wa/signature";
import { createHost, type Host } from "../src/host/host";
import { addBusiness, businessEnv, connectControl, databaseId, getBusiness, setSecret, setSettings, setStatus } from "../src/host/registry";
import { businesses, heldWebhooks } from "../src/host/schema";
import { loadHostConfig, mergeEnv } from "../src/host/settings";
import { splitWebhook } from "../src/host/webhook";
import { customers, menus, orders } from "../src/modules/kitchen/schema";
import { FakeLlm, harness, OWNER } from "./helpers";

const KEY = "k".repeat(40);
const CUSTOMER = "+12015550123";
const PHONE_ID = { a: "1001", b: "1002" } as const;
const hostEnv = {
  CONTROL_DATABASE_URL: "postgres://u:p@control.test/control",
  SECRETS_KEY: KEY,
  HOST_DOMAIN: "wa.test",
  WA_APP_SECRET: "shared-app-secret",
  WA_VERIFY_TOKEN: "shared-verify",
} as unknown as NodeJS.ProcessEnv;

type Alert = { message: string; fields: Record<string, unknown> };
let seq = 0;

async function setup(slugs: ("a" | "b")[] = ["a", "b"]) {
  const cfg = loadHostConfig(hostEnv);
  const control = await connectControl();
  const clock = { now: new Date("2026-10-19T12:00:00Z") };
  const tick = () => (clock.now = new Date(clock.now.getTime() + 1000));
  const dbs = new Map<string, DB>();
  const wa = new Map<string, DryRunWaClient>();
  const broken = new Set<string>();
  const alerts: Alert[] = [];
  setErrorSink((message, fields) => alerts.push({ message, fields }));

  for (const s of slugs) {
    await addBusiness(control, KEY, { slug: `kitchen-${s}`, name: `Kitchen ${s.toUpperCase()}` }, clock.now);
    await setSettings(control, `kitchen-${s}`, { WA_PHONE_NUMBER_ID: PHONE_ID[s], WA_WABA_ID: `9${PHONE_ID[s]}`, BOT_NUMBER: s === "a" ? "+12015550191" : "+12015550192", BOT_MODE: "live", OWNER_NUMBERS: OWNER, AREAS: "Heights" }, clock.now);
    await setSecret(control, KEY, `kitchen-${s}`, "DATABASE_URL", `postgres://u:p@db.test/${s}`, clock.now);
    await setSecret(control, KEY, `kitchen-${s}`, "WA_TOKEN", `token-${s}`, clock.now);
    await setStatus(control, `kitchen-${s}`, "active", clock.now);
  }
  const host = createHost(cfg, control, hostEnv, {
    now: () => clock.now,
    startWorkers: false,
    services: () => ({ llm: new FakeLlm() as never, sheets: undefined, parser: "fake" }),
    connect: async (url) => {
      if (broken.has(url)) throw new Error("connection refused");
      const db = dbs.get(url) ?? (await connectPglite());
      dbs.set(url, db);
      // The host closes databases when it stops a business; keep the data for its next start.
      return Object.create(db, { $client: { value: { end: async () => {} } } }) as DB;
    },
    wa: (c) => {
      const client = wa.get(c.waToken) ?? new DryRunWaClient(false);
      wa.set(c.waToken, client);
      return client;
    },
  });
  await host.sync();

  const change = (id: string, text: string, from = CUSTOMER, replyId?: string) => ({
    field: "messages",
    value: {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: id },
      messages: [
        {
          id: `wamid.${++seq}`,
          from: from.replace("+", ""),
          ...(replyId ? { type: "interactive", interactive: { type: "button_reply", button_reply: { id: replyId, title: text } } } : { type: "text", text: { body: text } }),
        },
      ],
    },
  });
  const entry = (id: string, ...changes: unknown[]) => ({ id: `9${id}`, changes });
  const post = async (entries: unknown[], o: { secret?: string; hostname?: string } = {}) => {
    const raw = JSON.stringify({ object: "whatsapp_business_account", entry: entries });
    return host.fetch(
      new Request(`https://${o.hostname ?? "wa.test"}/webhooks/whatsapp`, { method: "POST", body: raw, headers: { host: o.hostname ?? "wa.test", "x-hub-signature-256": sign(raw, o.secret ?? "shared-app-secret") } }),
    );
  };
  const drain = async () => {
    for (const r of host.running.values()) await r.worker.drain();
  };
  const sent = (s: "a" | "b") => wa.get(`token-${s}`)!.sent;
  const say = async (s: "a" | "b", from: string, text: string, replyId?: string) => {
    const n = sent(s).length;
    expect((await post([entry(PHONE_ID[s], change(PHONE_ID[s], text, from, replyId))])).status).toBe(200);
    await drain();
    return sent(s).slice(n);
  };
  const db = (s: "a" | "b") => dbs.get(`postgres://u:p@db.test/${s}`)!;
  const get = (hostname: string, path: string) => host.fetch(new Request(`https://${hostname}${path}`, { headers: { host: hostname } }));
  return { host, control, clock, tick, dbs, broken, alerts, change, entry, post, drain, sent, say, db, get };
}

const ctxOf = (host: Host, slug: string) => host.running.get(slug)!.deps;

describe("several businesses in one process", () => {
  afterEach(() => setErrorSink(null));

  it("keeps two kitchens with the same owner and customer apart", async () => {
    const t = await setup();
    expect([...t.host.running.keys()].sort()).toEqual(["kitchen-a", "kitchen-b"]);

    // A publishes a menu and takes an order.
    const preview = await t.say("a", OWNER, "MENU Mon: Dal makhani 6, Jeera rice 4, Roti 1. Cutoff 10:30");
    const publish = preview.flatMap((o) => (o.kind === "buttons" ? o.buttons : [])).find((b) => b.id.startsWith("menu_publish:"))!;
    await t.say("a", OWNER, "Publish", publish.id);
    await t.say("a", CUSTOMER, "Order");
    await t.say("a", CUSTOMER, "Asha");
    await t.say("a", CUSTOMER, "Heights", "area:0");
    await t.say("a", CUSTOMER, "Apt 4B");
    const summary = await t.say("a", CUSTOMER, "2 dal, 3 roti");
    expect(summary.map((o) => o.body).join("\n")).toContain("$15.00");

    expect(await t.db("a").select().from(orders)).toHaveLength(1);
    expect((await t.db("a").select().from(customers)).map((c) => c.name)).toEqual(["Asha"]);
    for (const table of [orders, customers, menus, inbox]) expect(await t.db("b").select().from(table)).toHaveLength(0);
    expect(t.sent("b")).toHaveLength(0);

    // The 24 h window is per number.
    expect(await windowOpen({ ...ctxOf(t.host, "kitchen-a") }, CUSTOMER)).toBe(true);
    expect(await windowOpen({ ...ctxOf(t.host, "kitchen-b") }, CUSTOMER)).toBe(false);

    // The same customer is new to B, and B answers with its own client.
    const hello = await t.say("b", CUSTOMER, "Order");
    expect(hello[0]?.to).toBe(CUSTOMER);

    // BOT OFF in A leaves B on.
    await t.say("a", OWNER, "BOT OFF");
    expect(await botOff(ctxOf(t.host, "kitchen-a"))).toBe(true);
    expect(await botOff(ctxOf(t.host, "kitchen-b"))).toBe(false);
    expect(await t.say("a", CUSTOMER, "menu")).toEqual([]);
    expect(await t.say("b", CUSTOMER, "Ravi")).not.toEqual([]);
  });

  it("splits one delivery about two numbers, and a redelivery changes nothing", async () => {
    const t = await setup();
    const entries = [t.entry(PHONE_ID.a, t.change(PHONE_ID.a, "hi a")), t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "hi b"))];
    for (let i = 0; i < 2; i++) expect((await t.post(entries)).status).toBe(200);
    await t.drain();
    for (const s of ["a", "b"] as const) {
      const rows = await t.db(s).select().from(inbox);
      expect(rows.map((r) => r.payload.text?.body)).toEqual([`hi ${s}`]);
      expect(await t.db(s).select().from(rawWebhooks)).toHaveLength(1);
    }
  });

  it("holds and alerts on a number nobody has, and delivers it once the business exists", async () => {
    const t = await setup(["a"]);
    expect((await t.post([t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "hello?"))])).status).toBe(200);
    const [held] = await t.control.select().from(heldWebhooks);
    expect(held).toMatchObject({ phoneNumberId: PHONE_ID.b, reason: "unknown_number", deliveredAt: null });
    expect(t.alerts.map((a) => a.fields.alert)).toContain("webhook_unknown_number");
    expect(await t.db("a").select().from(rawWebhooks)).toHaveLength(0);

    const receivedAt = t.clock.now;
    t.tick();
    await setSettings(t.control, "kitchen-a", { WA_PHONE_NUMBER_ID: PHONE_ID.b }, t.clock.now);
    await t.host.sync();
    await t.drain();
    const [row] = await t.db("a").select().from(inbox);
    expect(row?.payload.text?.body).toBe("hello?");
    expect(row?.createdAt).toEqual(receivedAt); // the reply window counts from when it really arrived
  });

  it("does not deliver held messages older than the reply window", async () => {
    const t = await setup(["a"]);
    await t.post([t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "old"))]);
    t.clock.now = new Date(t.clock.now.getTime() + 25 * 3600_000);
    await setSettings(t.control, "kitchen-a", { WA_PHONE_NUMBER_ID: PHONE_ID.b }, t.clock.now);
    await t.host.sync();
    expect(await t.db("a").select().from(rawWebhooks)).toHaveLength(0);
  });

  it("a broken business doesn't stop the other, is alerted once, and recovers with its messages", async () => {
    const t = await setup();
    t.broken.add("postgres://u:p@db.test/b");
    t.tick();
    await setSettings(t.control, "kitchen-b", { CUTOFF_TIME: "11:00" }, t.clock.now);
    await t.host.sync();
    await t.host.sync();
    expect([...t.host.running.keys()]).toEqual(["kitchen-a"]);
    expect(t.alerts.filter((a) => a.fields.alert === "business_down")).toHaveLength(1);
    expect(t.alerts.find((a) => a.fields.alert === "business_down")!.fields.business).toBe("kitchen-b");
    expect((await t.get("wa.test", "/health")).status).toBe(503);
    expect((await t.get("wa.test", "/healthz")).status).toBe(200);

    expect(await t.say("a", CUSTOMER, "Order")).not.toEqual([]);
    expect((await t.post([t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "Order"))])).status).toBe(200);

    t.broken.clear();
    await t.host.sync();
    await t.drain();
    expect(t.sent("b")).not.toHaveLength(0);
    const health = await t.get("wa.test", "/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, db: "ok", running: 2, failed: 0, heldWebhooks: 0 });
  });

  it("refuses two businesses on one database, or one on the control database", async () => {
    const t = await setup();
    t.tick();
    await setSecret(t.control, KEY, "kitchen-b", "DATABASE_URL", "postgres://other:x@db.test:5432/a?sslmode=require", t.clock.now);
    await t.host.sync();
    expect([...t.host.running.keys()]).toEqual(["kitchen-a"]);
    expect(t.host.failed.get("kitchen-b")?.error).toContain("same database as kitchen-a");
    t.tick();
    await setSecret(t.control, KEY, "kitchen-b", "DATABASE_URL", "postgres://u:p@control.test/control", t.clock.now);
    await t.host.sync();
    expect(t.host.failed.get("kitchen-b")?.error).toContain("control database");
    expect(databaseId("postgres://a:b@ep-x-pooler.us.neon.tech/db")).toBe(databaseId("postgres://c:d@ep-x.us.neon.tech/db?sslmode=require"));
  });

  it("pausing holds messages instead of answering", async () => {
    const t = await setup();
    t.tick();
    await setStatus(t.control, "kitchen-a", "paused", t.clock.now);
    await t.host.sync();
    await t.post([t.entry(PHONE_ID.a, t.change(PHONE_ID.a, "Order"))]);
    await t.drain();
    expect(t.sent("a")).toHaveLength(0);
    expect((await t.control.select().from(heldWebhooks))[0]?.reason).toBe("not_running");
    expect((await t.get("kitchen-a.wa.test", "/healthz")).status).toBe(503);
    expect(t.host.failed.size).toBe(0);
  });

  it("serves each business's pages on its own hostname", async () => {
    const t = await setup(["a"]);
    expect(await (await t.get("kitchen-a.wa.test", "/health")).json()).toMatchObject({ ok: true, mode: "live" });
    expect((await t.get("kitchen-a.wa.test", "/admin/kitchen")).status).not.toBe(404);
    expect((await t.get("wa.test", "/admin/kitchen")).status).toBe(404);
    expect((await t.get("nobody.wa.test", "/")).status).toBe(503);
    expect((await t.get("wa.test", "/privacy")).status).toBe(200);
    const verify = await t.get("wa.test", "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=shared-verify&hub.challenge=42");
    expect(await verify.text()).toBe("42");
    expect((await t.get("wa.test", "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42")).status).toBe(403);
  });

  it("checks signatures: shared app anywhere, a business's own app only on its hostname", async () => {
    const t = await setup();
    const a = [t.entry(PHONE_ID.a, t.change(PHONE_ID.a, "x"))];
    expect((await t.post(a, { secret: "forged" })).status).toBe(401);

    // Sent to B's hostname, a shared-app delivery still reaches A.
    expect((await t.post(a, { hostname: "kitchen-b.wa.test" })).status).toBe(200);
    expect(await t.db("a").select().from(rawWebhooks)).toHaveLength(1);
    expect(await t.db("b").select().from(rawWebhooks)).toHaveLength(0);

    t.tick();
    await setSecret(t.control, KEY, "kitchen-b", "WA_APP_SECRET", "b-own-app", t.clock.now);
    await t.host.sync();
    const b = [t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "y"))];
    expect((await t.post(b, { hostname: "kitchen-b.wa.test", secret: "b-own-app" })).status).toBe(200);
    expect((await t.post(b, { hostname: "kitchen-b.wa.test", secret: "shared-app-secret" })).status).toBe(401);
    expect((await t.post(b, { secret: "b-own-app" })).status).toBe(401);
    expect(await t.db("b").select().from(rawWebhooks)).toHaveLength(1);
  });

  it("asks Meta to send again when one business can't store its part", async () => {
    const t = await setup();
    const r = t.host.running.get("kitchen-b")!;
    const db = r.deps.db;
    r.deps.db = { insert: () => { throw new Error("db down"); } } as never;
    const entries = [t.entry(PHONE_ID.a, t.change(PHONE_ID.a, "hi")), t.entry(PHONE_ID.b, t.change(PHONE_ID.b, "hi"))];
    expect((await t.post(entries)).status).toBe(500);
    r.deps.db = db;
    expect((await t.post(entries)).status).toBe(200);
    for (const s of ["a", "b"] as const) expect(await t.db(s).select().from(rawWebhooks)).toHaveLength(1);
  });
});

describe("registry", () => {
  it("seals secrets, starts paused in shadow, and refuses typos and secrets as settings", async () => {
    const db = await connectControl();
    const cfg = loadHostConfig(hostEnv);
    const now = new Date("2026-10-19T12:00:00Z");
    const b = await addBusiness(db, KEY, { slug: "acme", name: "Acme" }, now);
    expect(b).toMatchObject({ status: "paused", settings: { BOT_MODE: "shadow", KITCHEN_NAME: "Acme" } });
    await expect(addBusiness(db, KEY, { slug: "acme", name: "Again" }, now)).rejects.toThrow(/already exists/);
    for (const slug of ["A", "a", "-x", "a_b", "www"]) await expect(addBusiness(db, KEY, { slug, name: "x" }, now)).rejects.toThrow(/Bad name/);
    await expect(setSettings(db, "acme", { BOT_MOD: "live" }, now)).rejects.toThrow(/Unknown setting/);
    await expect(setSettings(db, "acme", { WA_TOKEN: "x" }, now)).rejects.toThrow(/is a secret/);
    await expect(setSettings(db, "acme", { WA_PHONE_NUMBER_ID: "+1201" }, now)).rejects.toThrow(/digits only/);

    expect(() => businessEnv(b, cfg, hostEnv)).toThrow(/DATABASE_URL is not set/);
    await setSecret(db, KEY, "acme", "DATABASE_URL", "postgres://u:hunter2@x.test/acme", now);
    const row = await getBusiness(db, "acme");
    expect(JSON.stringify(row)).not.toContain("hunter2");
    expect(businessEnv(row, cfg, hostEnv)).toMatchObject({ DATABASE_URL: "postgres://u:hunter2@x.test/acme", PUBLIC_URL: "https://acme.wa.test", BUSINESS_ID: "acme" });
    expect(() => businessEnv(row, { ...cfg, SECRETS_KEY: "z".repeat(40) }, hostEnv)).toThrow(/Can't open/);

    // A sealed value copied into another business's row doesn't open there.
    await addBusiness(db, KEY, { slug: "other", name: "Other" }, now);
    await db.update(businesses).set({ secrets: row.secrets }).where(eq(businesses.slug, "other"));
    expect(() => businessEnv({ ...row, slug: "other" }, cfg, hostEnv)).toThrow(/Can't open/);
  });

  it("shares only listed host settings, and never mixes provider keys", () => {
    const host = { ...hostEnv, DATABASE_URL: "x", JOB_SECRET: "x", LLM_PROVIDER: "openai", LLM_API_KEY: "host-key", LLM_MODEL: "m", LLM_BASE_URL: "https://h", OPERATOR_NUMBERS: "+12015550100" } as unknown as NodeJS.ProcessEnv;
    const plain = mergeEnv(host, {});
    expect(plain).toMatchObject({ LLM_API_KEY: "host-key", WA_APP_SECRET: "shared-app-secret", OPERATOR_NUMBERS: "+12015550100" });
    for (const k of ["DATABASE_URL", "JOB_SECRET", "SECRETS_KEY", "CONTROL_DATABASE_URL"]) expect(plain).not.toHaveProperty(k);
    expect(mergeEnv(host, { LLM_BASE_URL: "https://theirs" })).not.toHaveProperty("LLM_API_KEY");
  });

  it("needs real host secrets", () => {
    expect(() => loadHostConfig({ ...hostEnv, WA_APP_SECRET: "" } as unknown as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadHostConfig({ ...hostEnv, SECRETS_KEY: "short" } as unknown as NodeJS.ProcessEnv)).toThrow();
  });
});

describe("splitWebhook", () => {
  it("passes a body about one number on untouched, and routes account changes by account", () => {
    const one = { object: "o", entry: [{ id: "w1", changes: [{ field: "messages", value: { metadata: { phone_number_id: "1" } } }] }] };
    const raw = `${JSON.stringify(one)} `;
    expect(splitWebhook(raw, one)).toEqual([{ phoneNumberId: "1", wabaId: "w1", body: one, raw }]);
    const account = { entry: [{ id: "w1", changes: [{ field: "account_update", value: {} }] }] };
    expect(splitWebhook("r", account)[0]).toMatchObject({ phoneNumberId: null, wabaId: "w1" });
    expect(splitWebhook("r", { hello: 1 })[0]).toMatchObject({ phoneNumberId: null, wabaId: null });
  });
});

it("a single business from the environment still works with no control database", async () => {
  const h = await harness();
  expect((await h.app.request("/healthz")).status).toBe(200);
});
