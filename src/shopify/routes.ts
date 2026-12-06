import type { Hono } from "hono";
import type { Deps } from "../modules/shopify/ctx";
import { errFields, log } from "../lib/log";
import { alertOrder, parseOrder, verifyShopify } from "./orderAlert";

/** POST /webhooks/shopify: "Order creation" webhook made in the store's admin. Absent unless SHOPIFY_* is set. */
export function registerShopify(app: Hono, deps: Deps) {
  const shop = deps.cfg.shopify;
  if (!shop) return;
  app.post("/webhooks/shopify", async (c) => {
    const raw = await c.req.text();
    if (!verifyShopify(raw, c.req.header("x-shopify-hmac-sha256"), shop.secret) || c.req.header("x-shopify-shop-domain")?.toLowerCase() !== shop.domain) {
      log.error("shopify webhook rejected: bad signature or store", { alert: "shopify_auth_rejected" });
      return c.text("unauthorized", 401);
    }
    if (c.req.header("x-shopify-topic") !== "orders/create") return c.text("ignored");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("bad json", 400);
    }
    const order = parseOrder(body);
    if (!order) {
      log.error("shopify order not understood", { alert: "shopify_bad_order" });
      return c.text("bad order", 422);
    }
    try {
      await alertOrder(deps, order);
    } catch (e) {
      // Not queued: a non-2xx makes Shopify redeliver. Database errors can quote the
      // message text, so only the error's type is logged.
      log.error("shopify alert failed", { error: e instanceof Error ? e.name : "unknown" });
      return c.text("try again", 500);
    }
    return c.text("ok");
  });
}
