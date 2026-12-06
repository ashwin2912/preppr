import type { Module } from "../module";
import { kitchenModule } from "./kitchen";
import { shopifyModule } from "./shopify";

/** Every module, in claim order: kitchen owners are checked before store staff. */
export const ALL_MODULES: Module[] = [kitchenModule, shopifyModule];
