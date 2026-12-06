import { createHmac } from "node:crypto";
import { z } from "zod";
import type { Ctx } from "./ctx";
import { kvDelete, kvGet, kvSet } from "../../core/db/kv";
import { tagIntent } from "../../core/inbound/state";
import { notifyOps, send, sendText, sendTemplate, windowOpen } from "../../core/wa/send";
import { secretEquals } from "../../core/wa/signature";
import type { Incoming } from "../../core/wa/types";

/** Only what the alert shows. Parsing drops everything else, shopper details included. */
const OrderSchema = z.object({
  id: z.union([z.number(), z.string()]),
  name: z.string().min(1),
  total_price: z.string(),
  currency: z.string(),
  line_items: z.array(z.object({ title: z.string(), variant_title: z.string().nullish(), quantity: z.number() })),
});
export type ShopifyOrder = z.infer<typeof OrderSchema>;

export const parseOrder = (body: unknown): ShopifyOrder | null => OrderSchema.safeParse(body).data ?? null;

/** Shopify's X-Shopify-Hmac-Sha256: base64 HMAC of the raw body. */
export const shopifySign = (raw: string, secret: string) => createHmac("sha256", secret).update(raw, "utf8").digest("base64");
export const verifyShopify = (raw: string, header: string | undefined, secret: string) => secretEquals(header, shopifySign(raw, secret));

const MAX_LINES = 10;
const oneLine = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const total = (o: ShopifyOrder) => (o.currency === "USD" ? `$${o.total_price}` : `${o.total_price} ${o.currency}`);
const variant = (v: string | null | undefined) => (v && v !== "Default Title" ? ` (${v})` : "");

export function formatOrderAlert(o: ShopifyOrder, store: string): string {
  const lines = o.line_items.slice(0, MAX_LINES).map((l) => `${l.quantity} × ${oneLine(l.title + variant(l.variant_title))}`);
  const more = o.line_items.length - MAX_LINES;
  if (more > 0) lines.push(`+ ${more} more`);
  return [`New order ${oneLine(o.name)} at ${store}`, ...lines, `Total: ${total(o)}`].join("\n");
}

const offKey = (phone: string) => `store_alerts_off:${phone}`;

/**
 * Queue one alert per store phone. Text inside the 24 h window, else the
 * template, else ops hear about it. Keys dedupe Shopify's redeliveries.
 */
export async function alertOrder(ctx: Ctx, o: ShopifyOrder): Promise<void> {
  const shop = ctx.cfg.shopify!;
  for (const to of shop.numbers) {
    if (await kvGet(ctx.db, offKey(to))) continue;
    const key = `shopify:${shop.domain}:${o.id}:${to}`;
    const body = formatOrderAlert(o, shop.name);
    if (await windowOpen(ctx, to)) {
      if (await send(ctx, { kind: "text", to, body }, key)) continue;
    }
    if (shop.template) {
      const items = o.line_items.reduce((n, l) => n + l.quantity, 0);
      const params = [shop.name, oneLine(o.name), String(items), total(o)];
      await sendTemplate(ctx, { kind: "template", to, name: shop.template, language: ctx.cfg.menuTemplateLang, params, buttons: [], body }, key);
      continue;
    }
    await notifyOps(ctx, "store_alert_not_sent", `Order alert ${oneLine(o.name)} not sent: 24 h window closed and no STORE_TEMPLATE`, { to });
  }
}

/** A store phone wrote to us: STOP, START or help. Never the kitchen's customer flow. */
export async function handleStore(ctx: Ctx, msg: Incoming): Promise<void> {
  const name = ctx.cfg.shopify!.name;
  const word = msg.text.trim().toUpperCase();
  await tagIntent(ctx, msg.id, "store");
  if (word === "STOP") {
    await kvSet(ctx.db, offKey(msg.phone), true, ctx.now());
    await sendText(ctx, msg.phone, `Order alerts for ${name} are off. Reply START to turn them on.`);
  } else if (word === "START") {
    await kvDelete(ctx.db, offKey(msg.phone));
    await sendText(ctx, msg.phone, `Order alerts for ${name} are on. Reply STOP to turn them off.`);
  } else {
    const off = await kvGet(ctx.db, offKey(msg.phone));
    await sendText(ctx, msg.phone, `This number sends new-order alerts for ${name}. They are ${off ? "off. Reply START to turn them on." : "on. Reply STOP to turn them off."}`);
  }
}
