import { z } from "zod";
import { normalizePhone } from "./lib/phone";
import { checkModules, fallbackOf, type Module } from "./module";

const csv = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

const EnvSchema = z.object({
  PORT: z.coerce.number().default(8080),
  WA_TOKEN: z.string().default(""),
  WA_PHONE_NUMBER_ID: z.string().default(""),
  /** meta = Cloud API direct (Graph); d360 = 360dialog (BSP pass-through, coexistence). */
  WA_PROVIDER: z.enum(["meta", "d360"]).default("meta"),
  /** meta: app secret for X-Hub-Signature-256 and the GET verify token. Required for meta only. */
  WA_APP_SECRET: z.string().default(""),
  WA_VERIFY_TOKEN: z.string().default(""),
  /** d360: shared secret 360dialog sends back in the X-Preppr-Secret header. Required for d360. */
  WA_WEBHOOK_SECRET: z.string().default(""),
  /** meta: WhatsApp Business Account id, for template sync/check. */
  WA_WABA_ID: z.string().default(""),
  WA_GRAPH_VERSION: z.string().default("v23.0"),
  WA_API_URL: z.string().url().optional(),
  WA_AUTH_HEADER: z.string().default("Authorization"),
  WA_COEXISTENCE: z
    .string()
    .optional()
    .transform((v) => v === "1" || v === "true"),
  /** Language of every template the modules send. */
  MENU_TEMPLATE_LANG: z.string().default("en_US"),
  WA_DRY_RUN: z
    .string()
    .optional()
    .transform((v) => v === "1" || v === "true"),
  BOT_NUMBER: z.string().min(1),
  BOT_MODE: z.enum(["shadow", "assist", "live"]).default("live"),
  OPERATOR_NUMBERS: z.string().default(""),
  SEND_FAIL_THRESHOLD: z.coerce.number().int().positive().default(3),
  DATABASE_URL: z.string().optional(),
  TZ: z.string().default("America/New_York"),
  /** Business name on the signup page (the kitchen module reads it too). */
  KITCHEN_NAME: z.string().default("Tiffin Kitchen"),
  /** Forces the module list (comma-separated names); unset = every module whose settings are present. */
  MODULES: z.string().optional(),
  JOB_SECRET: z.string().min(1),
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().default("production"),
  PUBLIC_URL: z.string().url().optional(),
  ADMIN_SECRET: z.string().optional(),
  META_APP_ID: z.string().optional(),
  ES_CONFIG_ID: z.string().optional(),
  ES_APP_SECRET: z.string().optional(),
  ES_GRAPH_VERSION: z.string().default("v27.0"),
  PRIVACY_EMAIL: z.string().optional(),
  PRIVACY_OPERATOR: z.string().default("Preppr"),
});

/** Settings every deployment has: WhatsApp, database, monitoring, public URLs, rollout. */
export type CoreConfig = {
  /** Enabled modules, in claim order (src/module.ts). */
  modules: Module[];
  port: number;
  waProvider: "meta" | "d360";
  /** d360 only: expected value of the X-Preppr-Secret webhook header. */
  waWebhookSecret: string;
  waWabaId: string;
  waToken: string;
  waPhoneNumberId: string;
  waAppSecret: string;
  waVerifyToken: string;
  waGraphVersion: string;
  waDryRun: boolean;
  /** Full messages endpoint; unset = Graph API for `waPhoneNumberId`. Set for a BSP proxy. */
  waApiUrl?: string;
  /** "Authorization" sends `Bearer <token>`; any other header gets the bare token (e.g. a BSP's API-key header). */
  waAuthHeader: string;
  /**
   * The number is shared with the owner's WhatsApp Business app (coexistence):
   * the menu goes out by API instead of broadcast lists, and the bot stays out
   * of chats the owner is handling.
   */
  coexistence: boolean;
  /** Language of the templates modules send. */
  menuTemplateLang: string;
  /** Bot number, digits only (wa.me format). */
  botNumber: string;
  /**
   * Rollout mode. shadow: read and record everything, send customers nothing.
   * assist: send only high-confidence order summaries (and the confirm flow
   * that follows); everything else waits for the owner (REVIEW). live: normal.
   * The owner's BOT OFF forces shadow behaviour regardless.
   */
  botMode: "shadow" | "assist" | "live";
  /** E.164; whoever runs the service. Ops alerts go here (and Sentry); always allowed to receive. */
  operatorNumbers: string[];
  /** Alert when more than this many sends dead-lettered in the last hour. */
  sendFailThreshold: number;
  databaseUrl?: string;
  tz: string;
  /** Business name shown on the signup page (KITCHEN_NAME). */
  businessName: string;
  jobSecret: string;
  sentryDsn?: string;
  sentryEnvironment: string;
  /** Public base URL of this service, for links the bot sends (chat viewer). */
  publicUrl?: string;
  /** Signs chat-viewer links; unset = viewer off. */
  adminSecret?: string;
  /** Embedded Signup (coexistence onboarding page): Meta app id and Facebook Login for Business configuration id. */
  metaAppId?: string;
  /** Contact on /privacy (privacy questions and deletion requests); unset = page says "the kitchen". */
  privacyEmail?: string;
  /** Who runs the service, named on /privacy. */
  privacyOperator: string;
  esConfigId?: string;
  /**
   * App secret of the Tech Provider app that runs Embedded Signup, when it isn't
   * the app in WA_APP_SECRET. Used for the code exchange, and also accepted on
   * webhook signatures so both apps can deliver during the switch-over.
   */
  esAppSecret?: string;
  /** Graph version for the signup page's SDK and the code exchange (production sends keep WA_GRAPH_VERSION). */
  esGraphVersion: string;
};

/** A module's own settings: undefined = off; throws when they're partly set. */
export type ModuleConfigFn = (env: NodeJS.ProcessEnv, core: CoreConfig) => object | undefined;

/**
 * Parse core settings, then each module's (`Module.config`), merged into one
 * object (a module's fields are there only when it's on). A module is on
 * when its settings are present, or exactly the MODULES list when set (a
 * listed module without its settings fails). At least one module must be on.
 */
export function loadConfig<T extends CoreConfig = CoreConfig>(env: NodeJS.ProcessEnv, all: Module[]): T {
  checkModules(all);
  const e = EnvSchema.parse(env);
  if (e.WA_PROVIDER === "meta" && (!e.WA_APP_SECRET || !e.WA_VERIFY_TOKEN))
    throw new Error("WA_PROVIDER=meta needs WA_APP_SECRET and WA_VERIFY_TOKEN");
  if (e.WA_PROVIDER === "d360" && !e.WA_WEBHOOK_SECRET) throw new Error("WA_PROVIDER=d360 needs WA_WEBHOOK_SECRET");
  const operatorNumbers = csv(e.OPERATOR_NUMBERS).map((n) => {
    const p = normalizePhone(n);
    if (!p) throw new Error(`Invalid OPERATOR_NUMBERS entry: ${n}`);
    return p;
  });
  const bot = normalizePhone(e.BOT_NUMBER);
  if (!bot) throw new Error(`Invalid BOT_NUMBER: ${e.BOT_NUMBER}`);
  const core: CoreConfig = {
    modules: [],
    port: e.PORT,
    waProvider: e.WA_PROVIDER,
    waWebhookSecret: e.WA_WEBHOOK_SECRET,
    waWabaId: e.WA_WABA_ID,
    waToken: e.WA_TOKEN,
    waPhoneNumberId: e.WA_PHONE_NUMBER_ID,
    waAppSecret: e.WA_APP_SECRET,
    waVerifyToken: e.WA_VERIFY_TOKEN,
    waGraphVersion: e.WA_GRAPH_VERSION,
    waDryRun: e.WA_DRY_RUN,
    waApiUrl: e.WA_API_URL || undefined,
    waAuthHeader: e.WA_AUTH_HEADER,
    coexistence: e.WA_COEXISTENCE,
    menuTemplateLang: e.MENU_TEMPLATE_LANG,
    botNumber: bot.slice(1),
    botMode: e.BOT_MODE,
    operatorNumbers,
    sendFailThreshold: e.SEND_FAIL_THRESHOLD,
    databaseUrl: e.DATABASE_URL,
    tz: e.TZ,
    businessName: e.KITCHEN_NAME,
    jobSecret: e.JOB_SECRET,
    sentryDsn: e.SENTRY_DSN || undefined,
    sentryEnvironment: e.SENTRY_ENVIRONMENT,
    publicUrl: e.PUBLIC_URL?.replace(/\/+$/, "") || undefined,
    adminSecret: e.ADMIN_SECRET || undefined,
    metaAppId: e.META_APP_ID || undefined,
    privacyEmail: e.PRIVACY_EMAIL || undefined,
    privacyOperator: e.PRIVACY_OPERATOR,
    esConfigId: e.ES_CONFIG_ID || undefined,
    esAppSecret: e.ES_APP_SECRET || undefined,
    esGraphVersion: e.ES_GRAPH_VERSION,
  };

  const forced = e.MODULES === undefined ? null : csv(e.MODULES);
  for (const name of forced ?? []) if (!all.some((m) => m.name === name)) throw new Error(`MODULES: unknown module ${name} (known: ${all.map((m) => m.name).join(", ")})`);
  const slices: object[] = [];
  const enabled: Module[] = [];
  for (const m of all) {
    if (forced && !forced.includes(m.name)) continue;
    const slice = m.config(env, core);
    if (!slice) {
      if (forced) throw new Error(`MODULES lists ${m.name} but its settings are missing`);
      continue;
    }
    slices.push(slice);
    enabled.push(m);
  }
  if (!enabled.length) throw new Error("No module is on: set OWNER_NUMBERS and AREAS (kitchen), SHOPIFY_* and STORE_* (store alerts), OPS_OWNER_NUMBERS (team and shifts), BRAIN_URL and BRAIN_SECRET (brain), or TEAM_BRAIN_URL and TEAM_BRAIN_SECRET (team)");
  const cfg = Object.assign({}, core, ...slices, { modules: enabled }) as T;
  const takers = enabled.filter((m) => fallbackOf(m, cfg) === true).map((m) => m.name);
  if (takers.length > 1) throw new Error(`Only one module can take messages from unknown numbers; on: ${takers.join(", ")}`);
  return cfg;
}
