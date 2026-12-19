import { and, count, eq, lt } from "drizzle-orm";
import type { Module } from "../../core/module";
import { brainConfig } from "./config";
import { brainCfg, brainCtx, brainDeps } from "./ctx";
import { answerFor, handleCustomer, handleOwner, pause } from "./customer";
import { brainLane, expireLate } from "./lane";
import { registerBrainApi } from "./routes";
import { brainEvents } from "./schema";

/** Open conversation with customers, answered by a service outside this repo (docs/brain-contract.md). */
export const brainModule: Module = {
  name: "brain",
  config: brainConfig,
  staffPhones: (cfg) => brainCfg(cfg).brain.owners,
  owners: (cfg) => brainCfg(cfg).brain.owners,
  rateLimitExempt: (ctx, phone) => brainCfg(ctx.cfg).brain.owners.includes(phone),
  claims: (ctx, phone) => brainCfg(ctx.cfg).brain.owners.includes(phone),
  fallback: "backup",
  handle: (core, msg, info) => {
    const ctx = brainCtx(core);
    return ctx.cfg.brain.owners.includes(msg.phone) ? handleOwner(ctx, msg) : handleCustomer(ctx, msg, info);
  },
  answers: (ctx, msg) => answerFor(brainCtx(ctx), msg),
  routes: (app, deps) => registerBrainApi(app, brainDeps(deps)),
  lanes: (deps) => [brainLane(brainDeps(deps))],
  periodic: (deps) => [{ name: "brain_late", everyMs: 60_000, run: async () => void (await expireLate(brainDeps(deps))) }],
  onEcho: async (deps, to) => void (await pause(brainDeps(deps), to)),

  async watchdog(deps, { alert }) {
    const old = new Date(deps.now().getTime() - 15 * 60_000);
    const [{ n }] = (await deps.db
      .select({ n: count() })
      .from(brainEvents)
      .where(and(eq(brainEvents.status, "pending"), lt(brainEvents.createdAt, old)))) as [{ n: number }];
    if (Number(n)) await alert("brain_backlog", deps.now().toISOString().slice(0, 13), "customer messages waiting more than 15 minutes for the brain", { waiting: Number(n) });
  },
};
