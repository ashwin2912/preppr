import { z } from "zod";

/** Secrets: sealed in the control database, never printed, set only through stdin. */
export const SECRET_KEYS = [
  "DATABASE_URL", "WA_TOKEN", "WA_APP_SECRET", "WA_VERIFY_TOKEN", "WA_WEBHOOK_SECRET", "ES_APP_SECRET", "JOB_SECRET", "ADMIN_SECRET",
  "ANTHROPIC_API_KEY", "LLM_API_KEY", "SHOPIFY_WEBHOOK_SECRET", "GOOGLE_SERVICE_ACCOUNT_JSON", "BRAIN_SECRET", "BRAIN_API_KEY",
] as const;

/** Plain settings a business can have. A closed list: a typo in BOT_MODE must fail, not go live. */
export const SETTING_KEYS = [
  "MODULES", "BOT_NUMBER", "BOT_MODE", "TZ", "KITCHEN_NAME", "PUBLIC_URL", "OPERATOR_NUMBERS", "SEND_FAIL_THRESHOLD",
  "WA_PROVIDER", "WA_GRAPH_VERSION", "WA_API_URL", "WA_AUTH_HEADER", "WA_COEXISTENCE", "WA_DRY_RUN", "MENU_TEMPLATE", "MENU_TEMPLATE_LANG",
  "META_APP_ID", "ES_CONFIG_ID", "ES_GRAPH_VERSION", "PRIVACY_EMAIL", "PRIVACY_OPERATOR",
  "OWNER_NUMBERS", "AREAS", "UNKNOWN_SENDERS", "OWNER_ONLY", "ORDER_CHANNEL", "ASSIST_MIN_CONFIDENCE", "WATCHDOG_NO_INBOUND_MIN", "CUTOFF_TIME",
  "PAYMENT_INSTRUCTIONS", "MENU_EXPECTED_BY", "KITCHEN_DAYS", "SHEET_ID", "LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "ANTHROPIC_MODEL",
  "SHOPIFY_SHOP", "STORE_NAME", "STORE_NUMBERS", "STORE_TEMPLATE",
  "OPS_OWNER_NUMBERS", "OPS_TEMPLATES", "OPS_REMIND_HOURS",
  "BRAIN_URL", "BRAIN_KIND", "BRAIN_MODEL", "BRAIN_OWNER_NUMBERS", "BRAIN_DAILY_CAP", "BRAIN_TIMEOUT_SEC",
] as const;

export const isSecretKey = (k: string) => (SECRET_KEYS as readonly string[]).includes(k);
export const isSettingKey = (k: string) => (SETTING_KEYS as readonly string[]).includes(k);

/** Host settings a business gets unless it has its own. */
const SHARED = ["WA_VERIFY_TOKEN", "WA_GRAPH_VERSION", "META_APP_ID", "ES_CONFIG_ID", "ES_GRAPH_VERSION", "OPERATOR_NUMBERS", "PRIVACY_EMAIL", "PRIVACY_OPERATOR"];
/** Taken together or not at all: mixing would send our key to their provider, or trust the wrong app. */
const SHARED_GROUPS = [
  ["LLM_PROVIDER", "LLM_API_KEY", "LLM_MODEL", "LLM_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"],
  ["WA_APP_SECRET", "ES_APP_SECRET"],
];

/** A business's environment: its own settings and secrets over the host's shared ones. Nothing else of the host's leaks in. */
export function mergeEnv(host: NodeJS.ProcessEnv, own: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of SHARED) if (host[k]) out[k] = host[k]!;
  for (const group of SHARED_GROUPS) if (!group.some((k) => own[k])) for (const k of group) if (host[k]) out[k] = host[k]!;
  return { ...out, ...own };
}

const HostEnv = z.object({
  PORT: z.coerce.number().default(8080),
  CONTROL_DATABASE_URL: z.string().min(1),
  SECRETS_KEY: z.string().min(32, "SECRETS_KEY must be at least 32 characters"),
  /** Businesses answer on `<slug>.<HOST_DOMAIN>`; the domain itself takes the shared webhook. */
  HOST_DOMAIN: z.string().regex(/^[a-z0-9.-]+\.[a-z]+$/, "HOST_DOMAIN is a bare domain, e.g. wa.example.com"),
  // An empty secret would accept forged webhooks.
  WA_APP_SECRET: z.string().min(1),
  WA_VERIFY_TOKEN: z.string().min(1),
  ES_APP_SECRET: z.string().optional(),
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().default("production"),
  PRIVACY_EMAIL: z.string().optional(),
  PRIVACY_OPERATOR: z.string().default("Preppr"),
});
export type HostConfig = z.infer<typeof HostEnv>;
export const loadHostConfig = (env: NodeJS.ProcessEnv): HostConfig => HostEnv.parse(env);
