/**
 * One-screen health check for the WhatsApp setup: key, webhook, template,
 * database, last webhook received. Exit code 1 if anything FAILs.
 *
 *   pnpm wa:check
 */
import { loadConfig } from "../src/modules";
import { connectPostgres } from "../src/core/db/client";
import { loadDotEnv } from "../src/core/lib/env";
import { formatChecks, runChecks } from "../src/core/ops/checks";
import { createProvider } from "../src/core/wa/provider";

loadDotEnv();
const cfg = loadConfig();
const db = cfg.databaseUrl ? await connectPostgres(cfg.databaseUrl, false).catch(() => null) : null;
const lines = await runChecks(cfg, createProvider(cfg), db);
console.log(formatChecks(lines));
process.exit(lines.some((l) => l.result === "FAIL") ? 1 : 0);
