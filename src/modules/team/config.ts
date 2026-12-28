import { z } from "zod";
import type { CoreConfig } from "../../core/config";
import { normalizePhone } from "../../core/lib/phone";
import { BRAIN_KINDS, type BrainKind } from "./brain";
import { DIRECTORY_KINDS, type DirectoryKind } from "./directory";

const flag = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true");

const TeamEnv = z.object({
  TEAM_BRAIN_URL: z.string().default(""),
  TEAM_BRAIN_SECRET: z.string().default(""),
  TEAM_BRAIN_KIND: z.enum(BRAIN_KINDS).default("http"),
  TEAM_BRAIN_TIMEOUT_SEC: z.coerce.number().int().min(1).max(300).default(60),
  /** People on the team besides every module's staff (owners, ops team, store staff). */
  TEAM_NUMBERS: z.string().default(""),
  /** all = every staff message goes to the brain; commands = only /remember, /decision, /summary, /ask. */
  TEAM_LOG: z.enum(["all", "commands"]).default("all"),
  /** Groups API: needs an Official Business Account and a number that isn't in the WhatsApp Business app. */
  TEAM_GROUPS: flag,
  /** How people address the bot in a group: "@vybd what did we decide about prices?" */
  TEAM_BOT_NAME: z.string().default("vybd"),
  /**
   * The number is a signup number: anyone who texts it can set up a business,
   * and teammates join with an invite link. Off = one business, from settings.
   */
  TEAM_SIGNUP: flag,
  /** Where businesses and their teams are kept (signup only). */
  TEAM_DIRECTORY: z.enum(DIRECTORY_KINDS).default("local"),
  /** New businesses a day, for the whole number; and per phone, ever. */
  TEAM_SIGNUP_DAILY_CAP: z.coerce.number().int().positive().default(25),
  TEAM_SIGNUP_PER_PHONE: z.coerce.number().int().positive().default(3),
  BUSINESS_ID: z.string().default("default"),
});

/** The team module's slice of `cfg` (docs/team-brain.md). */
export type TeamConfig = {
  team: {
    brain: { kind: BrainKind; url: string; secret: string; timeoutMs: number };
    /** Which business this is, as the brain knows it. */
    business: string;
    /** E.164, on top of every module's staff. */
    members: string[];
    log: "all" | "commands";
    groups: boolean;
    botName: string;
    /** Signup number: businesses come from the directory, not from settings. */
    signup: { directory: DirectoryKind; dailyCap: number; perPhone: number } | null;
  };
};

const isLocal = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/** On with TEAM_BRAIN_URL and TEAM_BRAIN_SECRET, off with neither; one without the other is an error. */
export function teamConfig(env: NodeJS.ProcessEnv, core: CoreConfig): TeamConfig | undefined {
  const e = TeamEnv.parse(env);
  if (!e.TEAM_BRAIN_URL && !e.TEAM_BRAIN_SECRET) return undefined;
  if (!e.TEAM_BRAIN_URL || !e.TEAM_BRAIN_SECRET) throw new Error("The team module needs both TEAM_BRAIN_URL and TEAM_BRAIN_SECRET");
  let url: URL;
  try {
    url = new URL(e.TEAM_BRAIN_URL);
  } catch {
    throw new Error("TEAM_BRAIN_URL is not a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url.hostname))) throw new Error("TEAM_BRAIN_URL must be https (http only for localhost)");
  if (e.TEAM_GROUPS && core.coexistence) throw new Error("TEAM_GROUPS can't be on with WA_COEXISTENCE: WhatsApp has no groups on numbers that are in the Business app");
  if (e.TEAM_GROUPS && core.waApiUrl) throw new Error("TEAM_GROUPS needs the Cloud API directly, not WA_API_URL");
  if (e.TEAM_SIGNUP && e.TEAM_GROUPS) throw new Error("TEAM_SIGNUP and TEAM_GROUPS together aren't supported yet");
  if (e.TEAM_SIGNUP && e.TEAM_NUMBERS) throw new Error("TEAM_NUMBERS is for one business; on a signup number people join with an invite link");
  const members = e.TEAM_NUMBERS.split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((n) => {
      const p = normalizePhone(n);
      if (!p || p === `+${core.botNumber}`) throw new Error(`Invalid TEAM_NUMBERS entry: ${n}`);
      return p;
    });
  const botName = e.TEAM_BOT_NAME.trim().replace(/^@/, "");
  if (!/^[\p{L}\p{N}_.-]{2,30}$/u.test(botName)) throw new Error("TEAM_BOT_NAME: 2 to 30 letters, digits, _ . -");
  return {
    team: {
      brain: { kind: e.TEAM_BRAIN_KIND, url: e.TEAM_BRAIN_URL, secret: e.TEAM_BRAIN_SECRET, timeoutMs: e.TEAM_BRAIN_TIMEOUT_SEC * 1000 },
      business: e.BUSINESS_ID,
      members: [...new Set(members)],
      log: e.TEAM_LOG,
      groups: e.TEAM_GROUPS,
      botName,
      signup: e.TEAM_SIGNUP ? { directory: e.TEAM_DIRECTORY, dailyCap: e.TEAM_SIGNUP_DAILY_CAP, perPhone: e.TEAM_SIGNUP_PER_PHONE } : null,
    },
  };
}
