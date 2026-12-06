import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/modules";
import { outbox, rawWebhooks } from "../src/core/db/schema";
import { customers } from "../src/modules/kitchen/schema";
import { shopifySign } from "../src/modules/shopify/orderAlert";
import { botOff } from "../src/core/wa/send";
import { harness, OWNER, testEnv } from "./helpers";

const A = "+12015550111";
const B = "+12015550112";
const SECRET = "shop-secret";
const SHOP = "acme.myshopify.com";
const env = { SHOPIFY_SHOP: SHOP, SHOPIFY_WEBHOOK_SECRET: SECRET, STORE_NAME: "Acme Candles", STORE_NUMBERS: `${A},${B}` };

const order = {
  id: 5001,
  name: "#1042",
  total_price: "54.00",
  currency: "USD",
  email: "shopper@example.com",
  phone: "+12015559999",
  note: "secret note",
  customer: { first_name: "Zelda" },
  shipping_address: { address1: "99 Hidden St" },
  line_items: [
    { title: "Lavender\ncandle", variant_title: "Default Title", quantity: 2 },
    { title: "Gift box", variant_title: "Large", quantity: 1 },
  ],
};
const PRIVATE = /shopper@|5559999|secret note|Zelda|Hidden/;

type H = Awaited<ReturnType<typeof harness>>;
function hook(h: H, body: unknown = order, o: { sig?: string; shop?: string; topic?: string } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return h.app.request("/webhooks/shopify", {
    method: "POST",
    body: raw,
    headers: { "x-shopify-hmac-sha256": o.sig ?? shopifySign(raw, SECRET), "x-shopify-shop-domain": o.shop ?? SHOP, "x-shopify-topic": o.topic ?? "orders/create" },
  });
}

/** Both staff phones have written in, so their 24 h windows are open. */
async function ready(extra: Record<string, string> = {}) {
  const h = await harness({ env: { ...env, ...extra } });
  await h.say(A, "hi");
  await h.say(B, "hi");
  return h;
}

/** What the bot sends for one Shopify call. */
async function sentFor(h: H, body: unknown = order) {
  const before = h.wa.sent.length;
  expect((await hook(h, body)).status).toBe(200);
  await h.drain();
  return h.wa.sent.slice(before);
}

const spyLogs = () => [vi.spyOn(console, "log"), vi.spyOn(console, "error")];
const logged = (logs: ReturnType<typeof spyLogs>) => JSON.stringify(logs.map((l) => l.mock.calls));
afterEach(() => vi.restoreAllMocks());

describe("shopify order alerts", () => {
  it("sends one alert per staff phone, once, with no shopper details", async () => {
    const logs = spyLogs();
    const h = await ready();
    const sent = await sentFor(h);
    expect(sent.map((m) => m.to).sort()).toEqual([A, B]);
    expect(sent[0]!.body).toBe("New order #1042 at Acme Candles\n2 × Lavender candle\n1 × Gift box (Large)\nTotal: $54.00");
    expect(await sentFor(h)).toEqual([]);
    expect(JSON.stringify([await h.db.select().from(outbox), await h.db.select().from(rawWebhooks)])).not.toMatch(PRIVATE);
    expect(logged(logs)).not.toMatch(PRIVATE);
  });

  it("rejects a bad signature, a wrong store and unreadable bodies; ignores other topics", async () => {
    const h = await ready();
    const before = h.wa.sent.length;
    expect((await hook(h, order, { sig: "nope" })).status).toBe(401);
    expect((await hook(h, order, { shop: "other.myshopify.com" })).status).toBe(401);
    expect((await hook(h, "{")).status).toBe(400);
    expect((await hook(h, { id: 1 })).status).toBe(422);
    expect((await hook(h, order, { topic: "orders/updated" })).status).toBe(200);
    await h.drain();
    expect(h.wa.sent.length).toBe(before);
  });

  it("closed window: sends the template when set", async () => {
    const h = await harness({ env: { ...env, STORE_TEMPLATE: "store_new_order" } });
    const sent = await sentFor(h);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ kind: "template", name: "store_new_order", params: ["Acme Candles", "#1042", "3", "$54.00"] });
  });

  it("closed window: tells ops when there is no template", async () => {
    const logs = spyLogs();
    const h = await harness({ env });
    expect(await sentFor(h)).toEqual([]);
    expect(logged(logs)).toContain("store_alert_not_sent");
    expect(logged(logs)).not.toMatch(PRIVATE);
  });

  it("STOP and START work per phone", async () => {
    const h = await ready();
    expect(h.texts(await h.say(A, "stop"))).toContain("are off");
    expect((await sentFor(h)).map((m) => m.to)).toEqual([B]);
    expect(h.texts(await h.say(A, "START"))).toContain("are on");
    expect((await sentFor(h, { ...order, id: 5002 })).map((m) => m.to).sort()).toEqual([A, B]);
  });

  it("staff never get sign-up or owner commands, even in owner-only mode", async () => {
    const h = await harness({ env: { ...env, OWNER_ONLY: "1" } });
    expect(h.texts(await h.say(A, "Order"))).toContain("new-order alerts for Acme Candles");
    await h.say(A, "BOT OFF");
    expect(await botOff(h)).toBe(false);
    expect(await h.db.select().from(customers)).toEqual([]);
  });

  it("BOT OFF does not block alerts; an owner listed as staff stays an owner", async () => {
    const h = await ready({ STORE_NUMBERS: `${A},${OWNER}` });
    await h.say(OWNER, "BOT OFF");
    expect(await botOff(h)).toBe(true);
    expect((await sentFor(h)).map((m) => m.to).sort()).toEqual([OWNER, A].sort());
  });

  it("asks Shopify to retry when the alert can't be queued", async () => {
    const h = await ready();
    vi.spyOn(h.db, "insert").mockImplementation(() => {
      throw new Error("db down");
    });
    expect((await hook(h)).status).toBe(500);
  });

  it("shortens long orders and names other currencies", async () => {
    const h = await ready();
    const sent = await sentFor(h, { ...order, currency: "EUR", line_items: Array.from({ length: 13 }, (_, i) => ({ title: `Item ${i}`, quantity: 1 })) });
    expect(sent[0]!.body).toContain("+ 3 more\nTotal: 54.00 EUR");
  });

  it("is off without settings, and refuses half-filled ones", async () => {
    const h = await harness();
    expect((await hook(h)).status).toBe(404);
    const load = (e: Record<string, string>) => loadConfig({ ...testEnv, ...e } as unknown as NodeJS.ProcessEnv);
    expect(() => load({ SHOPIFY_SHOP: SHOP })).toThrow(/Shopify alerts need/);
    expect(() => load({ ...env, SHOPIFY_SHOP: "acme.com" })).toThrow(/myshopify/);
    expect(() => load({ ...env, STORE_NUMBERS: "abc" })).toThrow(/STORE_NUMBERS/);
    expect(() => load({ ...env, STORE_NUMBERS: testEnv.BOT_NUMBER })).toThrow(/STORE_NUMBERS/);
  });
});
