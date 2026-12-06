/**
 * Create the coexistence menu-push template (MENU_TEMPLATE, default
 * daily_order_open, UTILITY, no dishes or prices) if it's missing, and print
 * its review status. With SHOPIFY_* set, the store's new-order template too.
 *
 *   pnpm wa:templates:sync
 */
import { loadConfig } from "../src/config";
import { loadDotEnv } from "../src/lib/env";
import { createProvider } from "../src/wa/provider";
import { menuTemplateDef, storeTemplateDef } from "../src/wa/provider/types";

loadDotEnv();
const cfg = loadConfig();
const provider = createProvider(cfg);
if (provider.sandbox) {
  console.log("Sandbox: only 360dialog's predefined templates exist. N/A.");
  process.exit(0);
}
const all = await provider.listTemplates();
const defs = [menuTemplateDef(cfg.menuTemplate, cfg.menuTemplateLang)];
if (cfg.shopify) defs.push(storeTemplateDef(cfg.shopify.template ?? "store_new_order", cfg.menuTemplateLang));
for (const def of defs) {
  const existing = all.filter((t) => t.name === def.name && t.language === def.language);
  for (const t of existing) console.log(`${t.name} (${t.language}): ${t.status}${t.category ? ` · ${t.category}` : ""}`);
  if (existing.some((t) => t.category && t.category.toUpperCase() !== "UTILITY"))
    console.log("⚠ Category is not UTILITY: edit the wording (no promotions) and resubmit, or US customers won't get it.");
  if (existing.length) continue;
  const created = await provider.createTemplate(def);
  console.log(`Created ${created.name} (${created.language}): ${created.status}${created.category ? ` · ${created.category}` : ""}`);
  console.log("Review usually takes minutes to a day; run this again to see the status.");
}
process.exit(0);
