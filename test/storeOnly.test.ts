import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { messages } from "../src/core/db/schema";
import { runWatchdog } from "../src/core/jobs/watchdog";
import { shopifySign } from "../src/modules/shopify/orderAlert";
import { harness } from "./helpers";

const STAFF = "+12015550111";
const STRANGER = "+12015550177";
const SECRET = "shop-secret";
const SHOP = "acme.myshopify.com";
const env = { SHOPIFY_SHOP: SHOP, SHOPIFY_WEBHOOK_SECRET: SECRET, STORE_NAME: "Acme Candles", STORE_NUMBERS: STAFF };
const order = { id: 7001, name: "#2001", total_price: "12.00", currency: "USD", line_items: [{ title: "Soap", variant_title: null, quantity: 3 }] };

const store = () => harness({ env, modules: ["shopify"] });
type H = Awaited<ReturnType<typeof store>>;

function hook(h: H) {
  const raw = JSON.stringify(order);
  return h.app.request("/webhooks/shopify", {
    method: "POST",
    body: raw,
    headers: { "x-shopify-hmac-sha256": shopifySign(raw, SECRET), "x-shopify-shop-domain": SHOP, "x-shopify-topic": "orders/create" },
  });
}

describe("store-only deployment (no kitchen)", () => {
  it("boots without OWNER_NUMBERS or AREAS, with only the shopify module", async () => {
    const h = await store();
    expect(h.cfg.modules.map((m) => m.name)).toEqual(["shopify"]);
    expect((h.cfg as { ownerNumbers?: unknown }).ownerNumbers).toBeUndefined();
    expect((await h.app.request("/healthz")).status).toBe(200);
  });

  it("has no kitchen routes", async () => {
    const h = await store();
    for (const path of ["/admin/kitchen", "/admin", "/order"]) expect((await h.app.request(path)).status, path).toBe(404);
    const cutoff = await h.app.request("/jobs/cutoff", { method: "POST", headers: { authorization: "Bearer job-secret" } });
    expect(cutoff.status).toBe(404);
  });

  it("runs no kitchen timed jobs or kitchen alarms", async () => {
    const h = await store();
    expect(h.worker.periodicNames()).toEqual(["watchdog"]);
    h.advance(6 * 60 * 60 * 1000); // past MENU_EXPECTED_BY on a weekday: the kitchen would alarm "no_menu"
    const fired = await runWatchdog({ db: h.db, wa: h.wa, cfg: h.cfg, now: () => h.clock.now });
    expect(fired).not.toContain("no_menu");
    expect(fired).toEqual([]);
  });

  it("leaves unknown senders unanswered", async () => {
    const h = await store();
    expect(await h.say(STRANGER, "hi, can I order?")).toEqual([]);
    const [m] = await h.db.select({ intent: messages.intent }).from(messages).where(eq(messages.phone, STRANGER));
    expect(m?.intent).toBe("unclaimed");
  });

  it("sends order alerts, and store staff can STOP and START them", async () => {
    const h = await store();
    expect(h.texts(await h.say(STAFF, "hi"))).toContain("new-order alerts for Acme Candles");
    expect((await hook(h)).status).toBe(200);
    await h.drain();
    expect(h.wa.sent.at(-1)).toMatchObject({ to: STAFF, body: "New order #2001 at Acme Candles\n3 × Soap\nTotal: $12.00" });
    expect(h.texts(await h.say(STAFF, "STOP"))).toContain("are off");
    expect(h.texts(await h.say(STAFF, "START"))).toContain("are on");
  });
});
