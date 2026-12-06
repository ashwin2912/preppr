import { loadConfig as loadWithModules, type Config } from "../config";
import type { Module } from "../module";
import { kitchenModule } from "./kitchen";
import { shopifyModule } from "./shopify";

/** Every module, in claim order: kitchen owners are checked before store staff. */
export const ALL_MODULES: Module[] = [kitchenModule, shopifyModule];

/** Core settings plus every module whose settings are present (or the MODULES list). */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => loadWithModules(env, ALL_MODULES);
