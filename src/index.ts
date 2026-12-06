import { serve } from "@hono/node-server";
import { createApp } from "./core/app";
import { loadConfig } from "./modules";
import { connectPglite, connectPostgres } from "./core/db/client";
import { log } from "./core/lib/log";
import { loadDotEnv } from "./core/lib/env";
import { llmFromEnv } from "./modules/kitchen/llm";
import { flushSentry, initSentry } from "./core/lib/sentry";
import { GoogleSheetSink } from "./modules/kitchen/sheets/client";
import { DryRunWaClient } from "./core/wa/client";
import { createProvider } from "./core/wa/provider";

loadDotEnv();
const cfg = loadConfig();
if (cfg.sentryDsn) initSentry(cfg.sentryDsn, cfg.sentryEnvironment);
else log.warn("SENTRY_DSN not set: errors are only logged");
const db = cfg.databaseUrl ? await connectPostgres(cfg.databaseUrl) : await connectPglite();
if (!cfg.databaseUrl) log.warn("DATABASE_URL not set: using in-memory PGlite, data is lost on restart");

const wa = cfg.waDryRun ? new DryRunWaClient() : createProvider(cfg);
const modules = cfg.modules.map((m) => m.name);

// Kitchen-only dependencies: the order parser and the Google Sheet export.
const kitchen = modules.includes("kitchen");
const picked = kitchen ? llmFromEnv() : null;
if (kitchen && !picked) throw new Error("No parser API key: set ANTHROPIC_API_KEY, or LLM_PROVIDER + LLM_API_KEY + LLM_MODEL");
const sheets = kitchen && cfg.googleServiceAccountJson && cfg.sheetId ? new GoogleSheetSink(cfg.googleServiceAccountJson, cfg.sheetId) : undefined;
if (kitchen && !sheets) log.warn("Google Sheet sync off: set GOOGLE_SERVICE_ACCOUNT_JSON and SHEET_ID to turn it on");
// Only kitchen code reads llm, and only when the kitchen is on.
const llm = picked?.llm ?? (null as never);
const deps = { db, wa, llm, cfg, sheets, now: () => new Date() };
const { app, worker } = createApp(deps);

const server = serve({ fetch: app.fetch, port: cfg.port }, (info) =>
  log.info("listening", { port: info.port, provider: cfg.waProvider, mode: cfg.botMode, dryRun: cfg.waDryRun, modules, parser: picked?.label ?? "none" }),
);
worker.start();

// Cloud Run sends SIGTERM before stopping an instance. Unfinished rows stay in
// Postgres either way; this just avoids waiting out their leases.
let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  server.close();
  await worker.stop();
  await flushSentry();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
