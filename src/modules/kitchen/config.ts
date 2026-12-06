import { z } from "zod";
import type { CoreConfig } from "../../core/config";
import { normalizePhone } from "../../core/lib/phone";

const csv = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const flag = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true");

const KitchenEnv = z.object({
  OWNER_NUMBERS: z.string().default(""),
  AREAS: z.string().default(""),
  WA_COEXISTENCE: flag,
  UNKNOWN_SENDERS: z.enum(["onboard", "order_only"]).optional(),
  OWNER_ONLY: flag,
  ORDER_CHANNEL: z.enum(["bot", "page"]).default("bot"),
  MENU_TEMPLATE: z.string().default("daily_order_open"),
  ASSIST_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.9),
  WATCHDOG_NO_INBOUND_MIN: z.coerce.number().int().positive().default(120),
  CUTOFF_TIME: z.string().regex(/^\d{1,2}:\d{2}$/).default("10:30"),
  PAYMENT_INSTRUCTIONS: z.string().default(""),
  KITCHEN_NAME: z.string().default("Tiffin Kitchen"),
  MENU_EXPECTED_BY: z.string().regex(/^\d{1,2}:\d{2}$/).default("09:00"),
  KITCHEN_DAYS: z.string().default("Mon,Tue,Wed,Thu,Fri,Sat"),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  SHEET_ID: z.string().optional(),
});

/** The kitchen's settings, merged into `cfg` when the kitchen module is on. */
export type KitchenConfig = {
  /** E.164 */
  ownerNumbers: string[];
  /** onboard: any new number gets sign-up. order_only: only numbers that ask to order. */
  unknownSenders: "onboard" | "order_only";
  /** Only owners get answers; everyone else is recorded and ignored (menu assistant on a test number). */
  ownerOnly: boolean;
  /**
   * Where customers order. bot: they message this number. page: our own /order page
   * (docs/order-page.md), with its link in the broadcast.
   */
  orderChannel: "bot" | "page";
  /** Utility template sent when a customer's 24 h window is closed (coexistence menu push). */
  menuTemplate: string;
  /** assist: minimum parser confidence to send an order summary (rules parser counts as 1). */
  assistMinConfidence: number;
  /** Alert when no webhook arrived for this many minutes while ordering is open. */
  watchdogNoInboundMin: number;
  cutoffTime: string;
  areas: string[];
  paymentInstructions: string;
  kitchenName: string;
  /** Alert if no menu is published by this local time on a kitchen day. */
  menuExpectedBy: string;
  /** "Mon".."Sun" */
  kitchenDays: string[];
  /** Both set = Google Sheet sync on. */
  googleServiceAccountJson?: string;
  sheetId?: string;
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Kitchen settings: on with OWNER_NUMBERS and AREAS, off with neither; one without the other is an error. */
export function kitchenConfig(env: NodeJS.ProcessEnv, core: CoreConfig): KitchenConfig | undefined {
  const e = KitchenEnv.parse(env);
  if (!e.OWNER_NUMBERS.trim() && !e.AREAS.trim()) return undefined;
  const ownerNumbers = csv(e.OWNER_NUMBERS).map((n) => {
    const p = normalizePhone(n);
    if (!p) throw new Error(`Invalid OWNER_NUMBERS entry: ${n}`);
    return p;
  });
  if (!ownerNumbers.length) throw new Error("The kitchen needs OWNER_NUMBERS (and AREAS)");
  // The bot can't take commands from itself; with coexistence the owner uses a personal number.
  if (ownerNumbers.includes(`+${core.botNumber}`)) throw new Error("OWNER_NUMBERS must not include BOT_NUMBER; use the owner's personal number");
  const kitchenDays = csv(e.KITCHEN_DAYS).map((d) => {
    const day = DAYS.find((x) => x.toLowerCase() === d.slice(0, 3).toLowerCase());
    if (!day) throw new Error(`Invalid KITCHEN_DAYS entry: ${d}`);
    return day;
  });
  const areas = csv(e.AREAS);
  if (areas.length === 0) throw new Error("AREAS must list at least one area");
  return {
    ownerNumbers,
    unknownSenders: e.UNKNOWN_SENDERS ?? (e.WA_COEXISTENCE ? "order_only" : "onboard"),
    ownerOnly: e.OWNER_ONLY,
    orderChannel: e.ORDER_CHANNEL,
    menuTemplate: e.MENU_TEMPLATE,
    assistMinConfidence: e.ASSIST_MIN_CONFIDENCE,
    watchdogNoInboundMin: e.WATCHDOG_NO_INBOUND_MIN,
    cutoffTime: e.CUTOFF_TIME,
    areas,
    paymentInstructions: e.PAYMENT_INSTRUCTIONS,
    kitchenName: e.KITCHEN_NAME,
    menuExpectedBy: e.MENU_EXPECTED_BY,
    kitchenDays,
    googleServiceAccountJson: e.GOOGLE_SERVICE_ACCOUNT_JSON || undefined,
    sheetId: e.SHEET_ID || undefined,
  };
}
