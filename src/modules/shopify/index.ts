import type { Module } from "../../module";
import { handleStore } from "../../shopify/orderAlert";
import { registerShopify } from "../../shopify/routes";
import { storeTemplateDef } from "../../wa/provider/types";

/** New-order alerts for one Shopify store's staff. */
export const shopifyModule: Module = {
  name: "shopify",
  staffPhones: (cfg) => cfg.shopify?.numbers ?? [],
  claims: (cfg, phone) => !!cfg.shopify?.numbers.includes(phone),
  handle: (ctx, msg) => handleStore(ctx, msg),
  routes: registerShopify,
  templates: (cfg) => (cfg.shopify ? [storeTemplateDef(cfg.shopify.template ?? "store_new_order", cfg.menuTemplateLang)] : []),
};
