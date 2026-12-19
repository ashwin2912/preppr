import type { CoreConfig } from "../../core/config";
import type { Ctx as CoreCtx } from "../../core/ctx";
import type { DB } from "../../core/db/client";
import type { OpsConfig } from "./config";

/** Core settings plus the team's. */
export type Config = CoreConfig & OpsConfig;
export type Ctx = Omit<CoreCtx, "cfg"> & { cfg: Config };
export type Deps = Omit<Ctx, "db"> & { db: DB };

// Core calls module hooks with core types; this module only runs when its settings are present.
export const opsCfg = (cfg: CoreConfig) => cfg as Config;
export const opsCtx = (ctx: CoreCtx) => ctx as Ctx;
export const opsDeps = (deps: Omit<CoreCtx, "db"> & { db: DB }) => deps as Deps;
