import type { TemplateDef } from "../../core/wa/provider/types";

/** New Shopify order, to the store's own staff (`docs/shopify-alerts.md`). No shopper details. */
export const storeTemplateDef = (name: string, language: string): TemplateDef => ({
  name,
  language,
  category: "UTILITY",
  body: "New order for {{1}}: {{2}}, {{3}} item(s), total {{4}}. Reply STOP to turn off these alerts.",
  examples: ["Acme Candles", "#1042", "3", "$54.00"],
  quickReplies: [],
});
