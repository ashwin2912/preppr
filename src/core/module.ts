import type { Hono } from "hono";
import type { CoreConfig, ModuleConfigFn } from "./config";
import type { Ctx } from "./ctx";
import type { InboxRow } from "./db/schema";
import type { Deps } from "./inbound/router";
import type { TemplateDef } from "./wa/provider/types";
import type { Incoming } from "./wa/types";

/** A timed job the worker runs from its start loop (never from tick/drain). */
export type Periodic = { name: string; everyMs: number; run: () => Promise<void> };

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
  /** Phones that may always receive messages (rollout gate). */
  staffPhones(cfg: CoreConfig): string[];
  /** Phones of the people who run the business: owner notices, delivery-failure alerts. */
  owners?(cfg: CoreConfig): string[];
  /** Senders not counted by the inbound rate limit. */
  rateLimitExempt?(cfg: CoreConfig, phone: string): boolean;
  /** Phones this module recognises by role (kitchen owner, store staff). */
  claims?(cfg: CoreConfig, phone: string): boolean;
  /** Handle a message from a claimed phone, or (fallback module only) from anyone else. */
  handle?(ctx: Ctx, msg: Incoming, info: InboundInfo): Promise<void>;
  /** The one module that gets unclaimed senders. At most one. */
  fallback?: boolean;
  /** HTTP routes. */
  routes?(app: Hono, deps: Deps): void;
  /** Timed jobs. */
  periodic?(deps: Deps): Periodic[];
  /** Extra checks for runWatchdog, after the core ones. */
  watchdog?(deps: Deps, tools: WatchdogTools): Promise<void>;
  /** Message templates this module sends (pnpm wa:templates:sync, wa:check). */
  templates?(cfg: CoreConfig): TemplateDef[];
  /** Coexistence: the owner typed to `to` in the Business app (the echo is already stored). */
  onEcho?(deps: Deps, to: string): Promise<void>;
  /** An inbound message used up its retries. Return true if handled (core then sends nothing). */
  inboundFailed?(ctx: Ctx, row: InboxRow, error: unknown): Promise<boolean>;
};

/** Enabled modules, in claim order. */
export const modulesOf = (cfg: CoreConfig): Module[] => cfg.modules;

/** Owners of every enabled module, deduped. */
export const ownerPhones = (cfg: CoreConfig): string[] => [...new Set(modulesOf(cfg).flatMap((m) => m.owners?.(cfg) ?? []))];

/** Some module lists this phone as staff. */
export const moduleStaff = (cfg: CoreConfig, phone: string) => modulesOf(cfg).some((m) => m.staffPhones(cfg).includes(phone));

/** The first module that claims this phone, else the fallback module, else null. */
export function moduleFor(cfg: CoreConfig, phone: string): { module: Module; claimed: boolean } | null {
  const mods = modulesOf(cfg);
  const claimer = mods.find((m) => m.claims?.(cfg, phone));
  if (claimer) return { module: claimer, claimed: true };
  const fb = mods.find((m) => m.fallback);
  return fb ? { module: fb, claimed: false } : null;
}

/** Checks the list: unique names, at most one fallback. */
export function checkModules(mods: Module[]) {
  const names = mods.map((m) => m.name);
  if (new Set(names).size !== names.length) throw new Error(`Duplicate module: ${names.join(",")}`);
  if (mods.filter((m) => m.fallback).length > 1) throw new Error("At most one module may be the fallback");
}
