import { loadConfig as loadWithModules } from "../core/config";
import type { Module } from "../core/module";
import { kitchenModule } from "./kitchen";
import type { KitchenConfig } from "./kitchen/config";
import { shopifyModule } from "./shopify";
import type { ShopifyConfig } from "./shopify/config";

/** Every module, in claim order: kitchen owners are checked before store staff. */
export const ALL_MODULES: Module[] = [kitchenModule, shopifyModule];

/**
 * Core plus every module's settings. A module's fields are only there when
 * it's on (its code runs only then); Shopify's slice is typed optional.
 */
export type AppConfig = Parameters<Module["staffPhones"]>[0] & KitchenConfig & Partial<ShopifyConfig>;

/** Core settings plus every module whose settings are present (or the MODULES list). */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): AppConfig => loadWithModules<AppConfig>(env, ALL_MODULES);
