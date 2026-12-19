import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { registerAdmin } from "./admin/routes";
import { conversationState } from "../../core/db/schema";
import { customers } from "./schema";
import { handleCustomerInbound } from "./flows/customerInbound";
import { forwardToOwner, TAKEOVER_MS } from "./flows/handoff";
import { registerOrderPage } from "./flows/orderPage";
import { handleOwner } from "./flows/owner";
import { pingHeld } from "./flows/review";
import { toIncoming } from "../../core/inbound/router";
import { runCutoff } from "./jobs/cutoff";
import { kitchenWatchdog } from "./jobs/kitchenWatchdog";
import { runMenuNudge } from "./jobs/menuNudge";
import { sheetSyncer } from "./jobs/sheetSync";
import { WATCHDOG_MS } from "../../core/jobs/worker";
import { log } from "../../core/lib/log";
import { ParserUnavailable } from "./llm/types";
import type { Module, Periodic } from "../../core/module";
import { menuTemplateDef } from "./templates";
import { sendText } from "../../core/wa/send";
import { secretEquals } from "../../core/wa/signature";
import { kitchenConfig } from "./config";
import { kitchenCfg, kitchenCtx, kitchenDeps } from "./ctx";

export const SHEET_SYNC_MS = 30_000;

/** The tiffin kitchen: owner commands and chat, customer ordering, kitchen page, cutoff. */
export const kitchenModule: Module = {
  name: "kitchen",
  config: kitchenConfig,
  staffPhones: (cfg) => kitchenCfg(cfg).ownerNumbers,
  owners: (cfg) => kitchenCfg(cfg).ownerNumbers,
  rateLimitExempt: (ctx, phone) => kitchenCfg(ctx.cfg).ownerNumbers.includes(phone),
  claims: (ctx, phone) => kitchenCfg(ctx.cfg).ownerNumbers.includes(phone),
  fallback: true,

  async handle(core, msg, info) {
    const ctx = kitchenCtx(core);
    if (ctx.cfg.ownerNumbers.includes(msg.phone)) {
      await handleOwner(ctx, msg);
      return;
    }
    await handleCustomerInbound(ctx, msg, info);
    await pingHeld(ctx, msg.phone, msg.id);
  },

  routes(app, core) {
    const deps = kitchenDeps(core);
    registerAdmin(app, deps);
    registerOrderPage(app, deps);
    // X-Job-Secret (original) or Authorization: Bearer (Cloudflare Worker cron).
    const cutoff = async (c: Context) => {
      const bearer = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (!secretEquals(c.req.header("x-job-secret"), deps.cfg.jobSecret) && !secretEquals(bearer, deps.cfg.jobSecret)) return c.text("forbidden", 403);
      return c.json(await runCutoff(deps));
    };
    app.post("/jobs/cutoff", cutoff);
    app.post("/internal/cutoff", cutoff);
  },

  periodic(core) {
    const deps = kitchenDeps(core);
    const jobs: Periodic[] = [{ name: "menu_nudge", everyMs: WATCHDOG_MS, run: async () => void (await runMenuNudge(deps)) }];
    if (deps.sheets) jobs.push({ name: "sheet_sync", everyMs: SHEET_SYNC_MS, run: sheetSyncer(deps) });
    return jobs;
  },

  watchdog: (deps, tools) => kitchenWatchdog(kitchenDeps(deps), tools),

  templates: (cfg) => [menuTemplateDef(kitchenCfg(cfg).menuTemplate, cfg.menuTemplateLang)],

  /** The owner typed to a customer in the Business app: pause the bot for them (RESUME turns it back on). */
  async onEcho(deps, to) {
    if (kitchenCfg(deps.cfg).ownerNumbers.includes(to)) return;
    const until = new Date(deps.now().getTime() + TAKEOVER_MS);
    const paused = await deps.db.update(customers).set({ humanTakeoverUntil: until }).where(eq(customers.phone, to)).returning({ phone: customers.phone });
    if (paused.length) {
      await deps.db.delete(conversationState).where(eq(conversationState.phone, to));
      log.info("owner replied in app, bot paused", { phone: to });
    }
  },

  async inboundFailed(ctx, row, error) {
    if (!(error instanceof ParserUnavailable)) return false;
    // The model is down: a person reads it instead of the customer retyping into the void.
    const [c] = await ctx.db.select().from(customers).where(eq(customers.phone, row.phone));
    await forwardToOwner(kitchenCtx(ctx), c ?? null, toIncoming(row.payload, row.phone), "Bot couldn't read this (parser down), please reply by hand");
    await sendText(ctx, row.phone, "Sorry, I'm having trouble reading messages right now. I've passed yours to the kitchen and they'll reply shortly 🙏");
    return true;
  },
};
