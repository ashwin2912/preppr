import type { TemplateDef } from "../../core/wa/provider/types";
import type { Outbound } from "../../core/wa/types";
import type { Ctx } from "./ctx";

type Template = Extract<Outbound, { kind: "template" }>;

/** Shift notices for people whose 24 h window is closed (docs/ops.md). Work schedule facts only, so they stay UTILITY. */
export const opsTemplateDefs = (language: string): TemplateDef[] => [
  {
    name: "shift_offer",
    language,
    category: "UTILITY",
    body: "Hi {{1}}, you are scheduled to work at {{2}} on {{3}}. Please confirm below if you can work this shift.",
    examples: ["Ravi", "Masala Cafe", "Fri, Dec 18, 5 PM - 11 PM"],
    quickReplies: ["Accept", "Can't work"],
  },
  {
    name: "shift_reminder",
    language,
    category: "UTILITY",
    body: "Hi {{1}}, a reminder of your scheduled shift at {{2}} on {{3}}. Tap below if you can no longer work it.",
    examples: ["Ravi", "Masala Cafe", "Fri, Dec 18, 5 PM - 11 PM"],
    quickReplies: ["I'll be there", "Can't work"],
  },
  {
    name: "shift_cover",
    language,
    category: "UTILITY",
    body: "Hi {{1}}, a shift at {{2}} on {{3}} needs cover. Tap below if you can work it.",
    examples: ["Priya", "Masala Cafe", "Fri, Dec 18, 5 PM - 11 PM"],
    quickReplies: ["I'll take it"],
  },
  {
    name: "shift_update",
    language,
    category: "UTILITY",
    body: "Schedule update from {{1}}: {{2}}. Reply SHIFTS to see the current schedule.",
    examples: ["Masala Cafe", "Ravi can't work Fri, Dec 18, 5 PM - 11 PM"],
    quickReplies: [],
  },
];

/** A send of one of the templates above, or null until they're approved (OPS_TEMPLATES=1). Params can't hold line breaks. */
export function opsTemplate(ctx: Ctx, to: string, name: "shift_offer" | "shift_reminder" | "shift_cover" | "shift_update", params: string[], buttons: string[], body: string): Template | null {
  if (!ctx.cfg.ops.templates) return null;
  return { kind: "template", to, name, language: ctx.cfg.menuTemplateLang, params: params.map((p) => p.replace(/\s+/g, " ").trim()), buttons, body };
}
