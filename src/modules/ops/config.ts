import { z } from "zod";
import type { CoreConfig } from "../../core/config";
import { normalizePhone } from "../../core/lib/phone";

const OpsEnv = z.object({
  OPS_OWNER_NUMBERS: z.string().default(""),
  OPS_TEMPLATES: z
    .string()
    .optional()
    .transform((v) => v === "1" || v === "true"),
  OPS_REMIND_HOURS: z.coerce.number().positive().max(24).default(3),
});

/** The ops module's slice of `cfg`: team and shifts for one business (docs/ops.md). */
export type OpsConfig = {
  ops: {
    /** E.164. Always owners; everyone else on the team is in `team_members`. */
    owners: string[];
    /** The shift templates (templates.ts) are approved on this WhatsApp account: use them when the 24 h window is closed. */
    templates: boolean;
    /** Shift reminder this many hours before the start (early shifts: the evening before). */
    remindHours: number;
  };
};

/** On when OPS_OWNER_NUMBERS is set. */
export function opsConfig(env: NodeJS.ProcessEnv, core: CoreConfig): OpsConfig | undefined {
  const e = OpsEnv.parse(env);
  const entries = e.OPS_OWNER_NUMBERS.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!entries.length) return undefined;
  const owners = entries.map((n) => {
    const p = normalizePhone(n);
    if (!p || p === `+${core.botNumber}`) throw new Error(`Invalid OPS_OWNER_NUMBERS entry: ${n}`);
    return p;
  });
  return { ops: { owners: [...new Set(owners)], templates: e.OPS_TEMPLATES, remindHours: e.OPS_REMIND_HOURS } };
}
