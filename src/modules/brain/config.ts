import { z } from "zod";
import type { CoreConfig } from "../../core/config";
import { normalizePhone } from "../../core/lib/phone";

const BrainEnv = z.object({
  BRAIN_URL: z.string().default(""),
  BRAIN_SECRET: z.string().default(""),
  BRAIN_KIND: z.enum(["http", "openai"]).default("http"),
  BRAIN_MODEL: z.string().default("openclaw/default"),
  BRAIN_API_KEY: z.string().default(""),
  BRAIN_OWNER_NUMBERS: z.string().default(""),
  BRAIN_DAILY_CAP: z.coerce.number().int().positive().default(500),
  BRAIN_TIMEOUT_SEC: z.coerce.number().int().min(1).max(300).default(60),
  BUSINESS_ID: z.string().default("default"),
});

/** The brain module's slice of `cfg` (docs/brain-contract.md). */
export type BrainConfig = {
  brain: {
    /** http = our signed contract; openai = a chat completions endpoint (a vyb-harness cell). */
    kind: "http" | "openai";
    url: string;
    /** http: signs requests. openai: sent as the Bearer token. */
    secret: string;
    model: string;
    /** Bearer key for POST /v1/messages; unset = the brain can only answer in its response. */
    apiKey?: string;
    /** E.164. Told when the brain can't answer; can send BOT OFF / BOT ON. Their messages never go to the brain. */
    owners: string[];
    /** Messages a day, for the whole business. */
    dailyCap: number;
    timeoutMs: number;
    /** Which business this is, as the brain knows it. */
    business: string;
  };
};

const isLocal = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/** On with BRAIN_URL and BRAIN_SECRET, off with neither; one without the other is an error. */
export function brainConfig(env: NodeJS.ProcessEnv, core: CoreConfig): BrainConfig | undefined {
  const e = BrainEnv.parse(env);
  if (!e.BRAIN_URL && !e.BRAIN_SECRET) return undefined;
  if (!e.BRAIN_URL || !e.BRAIN_SECRET) throw new Error("The brain needs both BRAIN_URL and BRAIN_SECRET");
  let url: URL;
  try {
    url = new URL(e.BRAIN_URL);
  } catch {
    throw new Error("BRAIN_URL is not a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url.hostname))) throw new Error("BRAIN_URL must be https (http only for localhost)");
  if (e.BRAIN_API_KEY && e.BRAIN_API_KEY.length < 24) throw new Error("BRAIN_API_KEY must be at least 24 characters");
  const owners = e.BRAIN_OWNER_NUMBERS.split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((n) => {
      const p = normalizePhone(n);
      if (!p || p === `+${core.botNumber}`) throw new Error(`Invalid BRAIN_OWNER_NUMBERS entry: ${n}`);
      return p;
    });
  return {
    brain: {
      kind: e.BRAIN_KIND,
      url: e.BRAIN_URL,
      secret: e.BRAIN_SECRET,
      model: e.BRAIN_MODEL,
      apiKey: e.BRAIN_API_KEY || undefined,
      owners: [...new Set(owners)],
      dailyCap: e.BRAIN_DAILY_CAP,
      timeoutMs: e.BRAIN_TIMEOUT_SEC * 1000,
      business: e.BUSINESS_ID,
    },
  };
}
