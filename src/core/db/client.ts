import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { errFields, log } from "../lib/log";
import * as schema from "./schema";

/** Works for both node-postgres (prod) and PGlite (tests, local simulate). */
export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? `${process.cwd()}/drizzle`;

export type ConnectOptions = {
  /** Connections in the pool (default 10). */
  max?: number;
  /** Give up connecting after this long (default: wait). */
  connectTimeoutMs?: number;
  /** Migrations folder (default: the business schema in drizzle/). */
  migrations?: string;
};

export async function connectPostgres(url: string, migrate = true, opts: ConnectOptions = {}): Promise<DB> {
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = new Pool({ connectionString: url, max: opts.max ?? 10, connectionTimeoutMillis: opts.connectTimeoutMs ?? 0 });
  // An idle connection dropped by the server is replaced on the next query; without a listener it would end the process.
  pool.on("error", (e) => log.warn("idle database connection lost", errFields(e)));
  const db = drizzle(pool, { schema });
  if (migrate) {
    const { migrate: run } = await import("drizzle-orm/node-postgres/migrator");
    try {
      await run(db, { migrationsFolder: opts.migrations ?? MIGRATIONS });
    } catch (e) {
      await pool.end().catch(() => {});
      throw e;
    }
  }
  return db as unknown as DB;
}

/** In-memory Postgres (PGlite) with migrations applied. */
export async function connectPglite(migrations = MIGRATIONS): Promise<DB> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: migrations });
  return db as unknown as DB;
}

/** Close the pool (or the in-memory database) behind a connection. */
export async function closeDb(db: DB): Promise<void> {
  const client = (db as unknown as { $client?: { end?: () => Promise<void>; close?: () => Promise<void> } }).$client;
  if (client?.end) await client.end();
  else await client?.close?.();
}

export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
/** Anything queries can run against: the root DB or an open transaction. */
export type Q = DB | Tx;
