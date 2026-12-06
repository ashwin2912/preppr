/**
 * Create the templates the enabled modules send if they're missing, and print
 * their review status: the kitchen's coexistence menu push (MENU_TEMPLATE,
 * default daily_order_open, UTILITY, no dishes or prices), and with SHOPIFY_*
 * set, the store's new-order template.
 *
 *   pnpm wa:templates:sync
 */
import { loadConfig } from "../src/modules";
import { loadDotEnv } from "../src/core/lib/env";
import { createProvider } from "../src/core/wa/provider";

loadDotEnv();
const cfg = loadConfig();
const provider = createProvider(cfg);
if (provider.sandbox) {
  console.log("Sandbox: only 360dialog's predefined templates exist. N/A.");
  process.exit(0);
}
const all = await provider.listTemplates();
const defs = cfg.modules.flatMap((m) => m.templates?.(cfg) ?? []);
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
