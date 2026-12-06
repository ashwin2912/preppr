import type { TemplateDef } from "../../core/wa/provider/types";

/** The coexistence menu push (`docs/coexistence-setup.md`). No dishes, prices or promotions: US numbers block marketing. */
export const menuTemplateDef = (name: string, language: string): TemplateDef => ({
  name,
  language,
  category: "UTILITY",
  body: "Hi {{1}}, ordering for {{2}} is open until {{3}}. Tap below to see today's menu or skip.",
  examples: ["Priya", "Mon Oct 19", "10:30 AM"],
  quickReplies: ["See menu", "Skip today"],
});
