import type { CoreConfig } from "../../core/config";
import type { Ctx as CoreCtx } from "../../core/ctx";
import type { DB } from "../../core/db/client";
import type { Llm } from "./llm/types";
import type { SheetSink } from "./sheets/client";
import type { KitchenConfig } from "./config";

/** Core settings plus the kitchen's. */
export type Config = CoreConfig & KitchenConfig;

/** What kitchen handlers get: core's Ctx with the kitchen's settings, parser and Sheet export. */
export type Ctx = Omit<CoreCtx, "cfg"> & {
  cfg: Config;
  llm: Llm;
  /** Google Sheet export; unset = sync off. */
  sheets?: SheetSink;
};

/** Ctx outside a message handler (`db` is the pool). */
export type Deps = Omit<Ctx, "db"> & { db: DB };

// Core calls module hooks with core types; the kitchen is only called when it's on,
// so its settings and deps (set up in src/index.ts) are there.
export const kitchenCfg = (cfg: CoreConfig) => cfg as Config;
export const kitchenCtx = (ctx: CoreCtx) => ctx as Ctx;
export const kitchenDeps = (deps: Omit<CoreCtx, "db"> & { db: DB }) => deps as Deps;
