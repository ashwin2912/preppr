import { serve } from "@hono/node-server";
import { createApp } from "./core/app";
import { loadConfig } from "./modules";
import { moduleServices } from "./modules/services";
import { connectPglite, connectPostgres } from "./core/db/client";
import { log } from "./core/lib/log";
import { loadDotEnv } from "./core/lib/env";
import { flushSentry, initSentry } from "./core/lib/sentry";
import { DryRunWaClient } from "./core/wa/client";
import { createProvider } from "./core/wa/provider";
import { createHost } from "./host/host";
import { connectControl } from "./host/registry";
import { loadHostConfig } from "./host/settings";

loadDotEnv();

/** Many businesses, listed in the control database (docs/multi-business.md). */
async function runHost() {
  const cfg = loadHostConfig(process.env);
  if (cfg.SENTRY_DSN) initSentry(cfg.SENTRY_DSN, cfg.SENTRY_ENVIRONMENT);
  else log.warn("SENTRY_DSN not set: errors are only logged");
  const host = createHost(cfg, await connectControl(cfg.CONTROL_DATABASE_URL), process.env);
  const server = serve({ fetch: host.fetch, port: cfg.PORT }, (info) => log.info("listening", { port: info.port, domain: cfg.HOST_DOMAIN }));
  await host.start();
  log.info("host ready", { running: host.running.size, failed: host.failed.size });
  return { server, stop: host.stop };
}

/** One business, from this process's environment. */
async function runSingle() {
  const cfg = loadConfig();
  if (cfg.sentryDsn) initSentry(cfg.sentryDsn, cfg.sentryEnvironment);
  else log.warn("SENTRY_DSN not set: errors are only logged");
  const { llm, sheets, parser } = moduleServices(cfg, process.env);
  const db = cfg.databaseUrl ? await connectPostgres(cfg.databaseUrl) : await connectPglite();
  if (!cfg.databaseUrl) log.warn("DATABASE_URL not set: using in-memory PGlite, data is lost on restart");
  const wa = cfg.waDryRun ? new DryRunWaClient() : createProvider(cfg);
  const modules = cfg.modules.map((m) => m.name);
  const { app, worker } = createApp({ db, wa, llm, cfg, sheets, now: () => new Date() } as Parameters<typeof createApp>[0]);
  const server = serve({ fetch: app.fetch, port: cfg.port }, (info) =>
    log.info("listening", { port: info.port, provider: cfg.waProvider, mode: cfg.botMode, dryRun: cfg.waDryRun, modules, parser }),
  );
  worker.start();
  return { server, stop: worker.stop };
}

const { server, stop } = process.env.CONTROL_DATABASE_URL ? await runHost() : await runSingle();

// The platform sends SIGTERM before stopping an instance. Unfinished rows stay in
// Postgres either way; this just avoids waiting out their leases.
let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  server.close();
  await stop();
  await flushSentry();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
