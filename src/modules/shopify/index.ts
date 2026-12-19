import type { Module } from "../../core/module";
import { handleStore } from "./orderAlert";
import { registerShopify } from "./routes";
import { storeTemplateDef } from "./templates";
import { shopifyConfig } from "./config";
import { shopifyCtx, shopifyDeps, type Config } from "./ctx";
import type { CoreConfig } from "../../core/config";

// Only called while the module is on, so its settings are there.
const store = (cfg: CoreConfig) => (cfg as Config).shopify;

/** New-order alerts for one Shopify store's staff. */
export const shopifyModule: Module = {
  name: "shopify",
  config: shopifyConfig,
  staffPhones: (cfg) => store(cfg).numbers,
  claims: (ctx, phone) => store(ctx.cfg).numbers.includes(phone),
  handle: (ctx, msg) => handleStore(shopifyCtx(ctx), msg),
  routes: (app, deps) => registerShopify(app, shopifyDeps(deps)),
  templates: (cfg) => [storeTemplateDef(store(cfg).template ?? "store_new_order", cfg.menuTemplateLang)],
};
