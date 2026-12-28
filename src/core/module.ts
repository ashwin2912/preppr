import type { Hono } from "hono";
import type { CoreConfig, ModuleConfigFn } from "./config";
import type { Ctx } from "./ctx";
import type { InboxRow } from "./db/schema";
import type { Deps } from "./inbound/router";
import type { TemplateDef } from "./wa/provider/types";
import type { Incoming } from "./wa/types";
import type { GroupField } from "./wa/normalize";

/** A timed job the worker runs from its start loop (never from tick/drain). */
export type Periodic = { name: string; everyMs: number; run: () => Promise<void> };

/**
 * A queue a module drains itself, in its own loop, because one item can take
 * long (a call to a brain). It never holds up the messages in the main loop.
 */
export type Lane = {
  name: string;
  /** Start what's due, without waiting for it. Returns how many items were started. */
  tick: () => Promise<number>;
  /** Resolves when nothing is in flight. */
  idle: () => Promise<void>;
  /** Cut short what's in flight (shutdown); it must be safe to run again. */
  stop: () => void;
};

/** What core tells a module about an inbound message it routes to it. */
export type InboundInfo = {
  profileName: string | null;
  /** Mark the message read (first attempt only, and only when the bot will answer). */
  markRead: () => Promise<void>;
};

/**
 * Helpers a module's watchdog checks use. Both fire once per key; they return
 * true when this call fired. `fired` collects every alert of the run.
 */
export type WatchdogTools = {
  /** Log an ERROR tagged `alert=<name>` (Sentry alert). */
  alert: (name: string, key: string, message: string, fields?: Record<string, unknown>) => Promise<boolean>;
  /** Same, and also WhatsApp OPERATOR_NUMBERS. */
  opsAlert: (name: string, key: string, message: string, fields?: Record<string, unknown>) => Promise<boolean>;
  /** True the first time `key` is seen (for nudges that aren't alerts). */
  firstTime: (key: string) => Promise<boolean>;
  fired: string[];
};

/**
 * One kind of business on the shared messaging core (kitchen, Shopify store).
 * Modules are listed in a fixed order; that order decides who claims a phone first.
 */
export type Module = {
  name: string;
  /** Parse this module's settings from the environment: undefined = off; throw when partly set. */
  config: ModuleConfigFn;
  /** Phones from settings that may always receive messages (rollout gate). */
  staffPhones(cfg: CoreConfig): string[];
  /** Same, for staff kept in the database (added without a redeploy). */
  isStaff?(ctx: Ctx, phone: string): Promise<boolean>;
  /** Phones of the people who run the business: owner notices, delivery-failure alerts. */
  owners?(cfg: CoreConfig): string[];
  /** Senders not counted by the inbound rate limit. */
  rateLimitExempt?(ctx: Ctx, phone: string): boolean | Promise<boolean>;
  /**
   * This one message is clearly for this module, whoever else claims the phone
   * (a kitchen owner who also runs the team types "Ravi Fri 5-11"). Asked of
   * every module before `claims`; must be strict: any doubt returns false.
   */
  takes?(ctx: Ctx, msg: Incoming): Promise<boolean>;
  /** Phones this module recognises by role (kitchen owner, store staff, team member). */
  claims?(ctx: Ctx, phone: string): boolean | Promise<boolean>;
  /** Handle a message from a claimed phone, or (fallback module only) from anyone else. */
  handle?(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void>;
  /**
   * Gets unclaimed senders. At most one enabled module is `true`; "backup" gets them only when no module is.
   * A function decides from the settings (the team module takes strangers only on a signup number).
   */
  fallback?: Fallback | ((cfg: CoreConfig) => Fallback);
  /**
   * Sees every one-to-one message before it is handled, whoever handles it
   * (the team module copies staff messages to the business brain). Must not
   * send anything to the sender and must be safe to run twice (retries).
   */
  observe?(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void>;
  /**
   * A message written in a WhatsApp group (`msg.chat` is the group, `msg.phone`
   * the participant). Group messages never reach `takes`, `claims` or `handle`:
   * one-to-one flows (orders, shift buttons) don't belong in a group.
   * Every module with this hook gets each group message.
   */
  handleGroup?(ctx: Ctx, msg: Incoming & { chat: string }, info: InboundInfo): Promise<void>;
  /** A Groups API webhook (`groups[]` item): created/deleted, joins and leaves, settings, suspension. Idempotent. */
  onGroupUpdate?(deps: Deps, field: GroupField, update: Record<string, unknown>): Promise<void>;
  /** Take a customer message another module couldn't answer (`ctx.passOn`). True = taken. */
  answers?(ctx: Ctx, msg: Incoming): Promise<boolean>;
  /** HTTP routes. */
  routes?(app: Hono, deps: Deps): void;
  /** Timed jobs. */
  periodic?(deps: Deps): Periodic[];
  /** Slow queues with their own loop. `deps.kick` wakes them. */
  lanes?(deps: Deps): Lane[];
  /** Extra checks for runWatchdog, after the core ones. */
  watchdog?(deps: Deps, tools: WatchdogTools): Promise<void>;
  /** Message templates this module sends (pnpm wa:templates:sync, wa:check). */
  templates?(cfg: CoreConfig): TemplateDef[];
  /** Coexistence: the owner typed to `to` in the Business app (the echo is already stored). */
  onEcho?(deps: Deps, to: string): Promise<void>;
  /** An inbound message used up its retries. Return true if handled (core then sends nothing). */
  inboundFailed?(ctx: Ctx, row: InboxRow, error: unknown): Promise<boolean>;
};

export type Fallback = boolean | "backup" | undefined;
export const fallbackOf = (m: Module, cfg: CoreConfig): Fallback => (typeof m.fallback === "function" ? m.fallback(cfg) : m.fallback);

/** Enabled modules, in claim order. */
export const modulesOf = (cfg: CoreConfig): Module[] => cfg.modules;

/** Owners of every enabled module, deduped. */
export const ownerPhones = (cfg: CoreConfig): string[] => [...new Set(modulesOf(cfg).flatMap((m) => m.owners?.(cfg) ?? []))];

/** Some module lists this phone as staff, in its settings or its tables. */
export async function moduleStaff(ctx: Ctx, phone: string): Promise<boolean> {
  const mods = modulesOf(ctx.cfg);
  if (mods.some((m) => m.staffPhones(ctx.cfg).includes(phone))) return true;
  for (const m of mods) if (await m.isStaff?.(ctx, phone)) return true;
  return false;
}

/** The module that takes this message, else the first that claims its sender, else the fallback module, else null. */
export async function moduleFor(ctx: Ctx, msg: Incoming): Promise<{ module: Module; claimed: boolean } | null> {
  const mods = modulesOf(ctx.cfg);
  for (const m of mods) if (await m.takes?.(ctx, msg)) return { module: m, claimed: true };
  for (const m of mods) if (await m.claims?.(ctx, msg.phone)) return { module: m, claimed: true };
  const fb = mods.find((m) => fallbackOf(m, ctx.cfg) === true) ?? mods.find((m) => fallbackOf(m, ctx.cfg) === "backup");
  return fb ? { module: fb, claimed: false } : null;
}

/** Checks the list: unique names, at most one fallback. */
export function checkModules(mods: Module[]) {
  const names = mods.map((m) => m.name);
  if (new Set(names).size !== names.length) throw new Error(`Duplicate module: ${names.join(",")}`);
  if (mods.filter((m) => m.fallback === true).length > 1) throw new Error("At most one module may be the fallback");
}
