import { WATCHDOG_MS } from "../../core/jobs/worker";
import type { Module } from "../../core/module";
import { opsConfig } from "./config";
import { opsCfg, opsCtx, opsDeps } from "./ctx";
import { handleTeamMessage, takesMessage } from "./flows/router";
import { isManager, personOf } from "./flows/team";
import { runReminders } from "./jobs/reminders";
import { opsTemplateDefs } from "./templates";

/** Running the place: the team, their shifts and reminders (docs/ops.md). */
export const opsModule: Module = {
  name: "ops",
  config: opsConfig,
  staffPhones: (cfg) => opsCfg(cfg).ops.owners,
  isStaff: async (ctx, phone) => (await personOf(opsCtx(ctx), phone)) !== null,
  owners: (cfg) => opsCfg(cfg).ops.owners,
  rateLimitExempt: async (ctx, phone) => {
    const p = await personOf(opsCtx(ctx), phone);
    return !!p && isManager(p);
  },
  takes: (ctx, msg) => takesMessage(opsCtx(ctx), msg),
  claims: async (ctx, phone) => (await personOf(opsCtx(ctx), phone)) !== null,
  handle: (ctx, msg) => handleTeamMessage(opsCtx(ctx), msg),
  periodic: (deps) => [{ name: "shift_reminders", everyMs: WATCHDOG_MS, run: async () => void (await runReminders(opsDeps(deps))) }],
  templates: (cfg) => opsTemplateDefs(cfg.menuTemplateLang),
};
