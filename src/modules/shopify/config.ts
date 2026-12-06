import { z } from "zod";
import type { CoreConfig } from "../../core/config";
import { normalizePhone } from "../../core/lib/phone";

const ShopifyEnv = z.object({
  SHOPIFY_SHOP: z.string().default(""),
  SHOPIFY_WEBHOOK_SECRET: z.string().default(""),
  STORE_NAME: z.string().default(""),
  STORE_NUMBERS: z.string().default(""),
  STORE_TEMPLATE: z.string().default(""),
});

/** New-order alerts for one Shopify store (docs/shopify-alerts.md). */
export type StoreConfig = {
  /** "acme.myshopify.com" */
  domain: string;
  secret: string;
  name: string;
  /** E.164 */
  numbers: string[];
  /** Approved utility template for a closed 24 h window; unset = no template sends. */
  template?: string;
};

/** The Shopify module's slice of `cfg`. */
export type ShopifyConfig = { shopify: StoreConfig };

/** All four required SHOPIFY_* / STORE_* values, or none (module off). */
export function shopifyConfig(env: NodeJS.ProcessEnv, core: CoreConfig): ShopifyConfig | undefined {
  const e = ShopifyEnv.parse(env);
  const bot = `+${core.botNumber}`;
  const domain = e.SHOPIFY_SHOP.trim().toLowerCase();
  const required = [domain, e.SHOPIFY_WEBHOOK_SECRET, e.STORE_NAME, e.STORE_NUMBERS];
  if (required.every((v) => !v)) return undefined;
  if (required.some((v) => !v)) throw new Error("Shopify alerts need SHOPIFY_SHOP, SHOPIFY_WEBHOOK_SECRET, STORE_NAME and STORE_NUMBERS");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) throw new Error("SHOPIFY_SHOP must look like name.myshopify.com");
  const numbers = e.STORE_NUMBERS.split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((n) => {
      const p = normalizePhone(n);
      if (!p || p === bot) throw new Error(`Invalid STORE_NUMBERS entry: ${n}`);
      return p;
    });
  if (!numbers.length) throw new Error("STORE_NUMBERS must list at least one phone");
  return { shopify: { domain, secret: e.SHOPIFY_WEBHOOK_SECRET, name: e.STORE_NAME, numbers: [...new Set(numbers)], template: e.STORE_TEMPLATE || undefined } };
}
