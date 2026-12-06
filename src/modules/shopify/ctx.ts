import type { CoreConfig } from "../../core/config";
import type { Ctx as CoreCtx } from "../../core/ctx";
import type { DB } from "../../core/db/client";
import type { ShopifyConfig } from "./config";

/** Core settings plus the store's. */
export type Config = CoreConfig & ShopifyConfig;
export type Ctx = Omit<CoreCtx, "cfg"> & { cfg: Config };
export type Deps = Omit<Ctx, "db"> & { db: DB };

// Core calls module hooks with core types; this module only runs when its settings are present.
export const shopifyCtx = (ctx: CoreCtx) => ctx as Ctx;
export const shopifyDeps = (deps: Omit<CoreCtx, "db"> & { db: DB }) => deps as Deps;
