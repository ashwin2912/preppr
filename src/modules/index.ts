import { loadConfig as loadWithModules } from "../core/config";
import type { Module } from "../core/module";
import { brainModule } from "./brain";
import type { BrainConfig } from "./brain/config";
import { kitchenModule } from "./kitchen";
import type { KitchenConfig } from "./kitchen/config";
import { opsModule } from "./ops";
import type { OpsConfig } from "./ops/config";
import { shopifyModule } from "./shopify";
import { teamModule } from "./team";
import type { TeamConfig } from "./team/config";
import type { ShopifyConfig } from "./shopify/config";

/**
 * Every module, in claim order: kitchen owners are checked before store staff, then the team, then the brain's owners.
 * The team module claims no one; it's first so its strict `takes` (/commands from staff) is asked before the others.
 */
export const ALL_MODULES: Module[] = [teamModule, kitchenModule, shopifyModule, opsModule, brainModule];

/**
 * Core plus every module's settings. A module's fields are only there when
 * it's on (its code runs only then); the Shopify and ops slices are typed optional.
 */
export type AppConfig = Parameters<Module["staffPhones"]>[0] & KitchenConfig & Partial<ShopifyConfig> & Partial<OpsConfig> & Partial<BrainConfig> & Partial<TeamConfig>;

/** Core settings plus every module whose settings are present (or the MODULES list). */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): AppConfig => loadWithModules<AppConfig>(env, ALL_MODULES);
