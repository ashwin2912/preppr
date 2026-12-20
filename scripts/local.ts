/**
 * Run preppr for several businesses on this computer, in Docker (docs/local.md).
 *
 *   pnpm local up                          build and start; first time also adds two demo businesses
 *   pnpm local say <slug> <phone> <text>   pretend to be that phone and print the reply (dry-run businesses only)
 *   pnpm local biz ...                     `pnpm biz ...` for the local service
 *   pnpm local db <name>                   create an empty local database and print its URL
 *   pnpm local logs | down                 down keeps the data
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { and, desc, eq, gt } from "drizzle-orm";
import pg from "pg";
import { closeDb, connectPostgres } from "../src/core/db/client";
import { outbox } from "../src/core/db/schema";
import { loadDotEnv } from "../src/core/lib/env";
import { normalizePhone } from "../src/core/lib/phone";
import { sign } from "../src/core/wa/signature";
import { addBusiness, businessEnv, connectControl, getBusiness, listBusinesses, setSecret, setSettings, setStatus } from "../src/host/registry";
import { loadHostConfig } from "../src/host/settings";

const ENV = ".env.local";
const BASE = "http://localhost:8090";
const [cmd, ...args] = process.argv.slice(2);

function run(bin: string, argv: string[], env: NodeJS.ProcessEnv = process.env): void {
  const r = spawnSync(bin, argv, { stdio: "inherit", env });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const compose = (...a: string[]) => run("docker", ["compose", "--env-file", ENV, "-f", "deploy/local/docker-compose.yml", ...a]);
const secret = () => randomBytes(32).toString("hex");

/** Only this file's settings count: a shell variable must not point these commands at a real database. */
function loadLocal() {
  if (!existsSync(ENV)) throw new Error("Not set up yet: run `pnpm local up`");
  for (const k of ["CONTROL_DATABASE_URL", "SECRETS_KEY", "HOST_DOMAIN", "WA_APP_SECRET", "WA_VERIFY_TOKEN"]) delete process.env[k];
  loadDotEnv(ENV);
  const host = loadHostConfig(process.env);
  if (new URL(host.CONTROL_DATABASE_URL).hostname !== "localhost") throw new Error(`${ENV} points at a database that isn't on this computer`);
  return host;
}

const dbUrl = (control: string, name: string) => Object.assign(new URL(control), { pathname: `/${name}` }).toString();

async function createDatabase(control: string, name: string): Promise<string> {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error("Database names are lowercase letters, digits and _");
  const client = new pg.Client({ connectionString: control });
  await client.connect();
  try {
    const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [name]);
    if (!rowCount) await client.query(`create database "${name}"`);
  } finally {
    await client.end();
  }
  return dbUrl(control, name);
}

async function up() {
  if (!existsSync(ENV)) {
    const password = secret();
    const lines = {
      POSTGRES_PASSWORD: password,
      CONTROL_DATABASE_URL: `postgres://preppr:${password}@localhost:55432/control`,
      SECRETS_KEY: secret(),
      HOST_DOMAIN: "preppr.localhost",
      WA_APP_SECRET: secret(),
      WA_VERIFY_TOKEN: secret(),
      PORT: "8090",
    };
    writeFileSync(ENV, `# Local only (pnpm local up). Not for a real deployment.\n${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join("\n")}\n`, { mode: 0o600 });
  }
  const host = loadLocal();
  compose("up", "-d", "--build", "--wait");

  const control = await connectControl(host.CONTROL_DATABASE_URL);
  try {
    if (!(await listBusinesses(control)).length) {
      const demos: { slug: string; name: string; id: string; bot: string; settings: Record<string, string>; secrets: Record<string, string> }[] = [
        { slug: "demo-shop", name: "Demo Shop", id: "1001", bot: "+12015550191", settings: { BRAIN_URL: "http://localhost:8091/" }, secrets: { BRAIN_SECRET: secret() } },
        { slug: "demo-team", name: "Demo Team", id: "1002", bot: "+12015550192", settings: { OPS_OWNER_NUMBERS: "+12015550100" }, secrets: {} },
      ];
      for (const d of demos) {
        const now = new Date();
        const url = await createDatabase(host.CONTROL_DATABASE_URL, d.slug.replace("-", "_"));
        await addBusiness(control, host.SECRETS_KEY, { slug: d.slug, name: d.name }, now);
        await setSettings(control, d.slug, { WA_PHONE_NUMBER_ID: d.id, BOT_NUMBER: d.bot, BOT_MODE: "live", WA_DRY_RUN: "1", PUBLIC_URL: `http://${d.slug}.preppr.localhost:8090`, ...d.settings }, now);
        for (const [k, v] of Object.entries({ DATABASE_URL: url, ...d.secrets })) await setSecret(control, host.SECRETS_KEY, d.slug, k, v, now);
        await setStatus(control, d.slug, "active", now);
      }
    }
    const want = (await listBusinesses(control)).filter((b) => b.status === "active").length;
    let health = { running: 0, failed: 0 };
    for (let i = 0; i < 90 && health.running + health.failed < want; i++) {
      await sleep(500);
      health = await fetch(`${BASE}/health`).then((r) => r.json() as Promise<typeof health>).catch(() => health);
    }
    console.log(`\n${BASE}/health: ${health.running} running, ${health.failed} failed`);
    if (health.failed || health.running < want) throw new Error("Not every business started: see `pnpm local logs`");
    console.log(`Try:\n  pnpm local say demo-shop +12015550123 "What are your hours?"\n  pnpm local say demo-team +12015550100 "TEAM"`);
  } finally {
    await closeDb(control);
  }
}

async function say(slug: string, from: string, text: string) {
  const host = loadLocal();
  const phone = normalizePhone(from);
  if (!phone) throw new Error(`Not a phone number: ${from}`);
  const control = await connectControl(host.CONTROL_DATABASE_URL);
  const b = await getBusiness(control, slug).finally(() => closeDb(control));
  if (b.settings.WA_DRY_RUN !== "1") throw new Error(`${slug} sends real WhatsApp messages (WA_DRY_RUN isn't 1); text it from a phone instead`);
  const env = businessEnv(b, host, process.env);
  const db = await connectPostgres(env.DATABASE_URL!, false, { max: 1 });
  try {
    const [last] = await db.select({ id: outbox.id }).from(outbox).orderBy(desc(outbox.id)).limit(1);
    const value = { messaging_product: "whatsapp", metadata: { phone_number_id: b.phoneNumberId }, messages: [{ id: `wamid.local.${secret()}`, from: phone.slice(1), type: "text", text: { body: text } }] };
    const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: b.wabaId ?? "local", changes: [{ field: "messages", value }] }] });
    const own = !!b.secrets.WA_APP_SECRET;
    const r = await fetch(`${own ? `http://${slug}.preppr.localhost:8090` : BASE}/webhooks/whatsapp`, { method: "POST", body: raw, headers: { "x-hub-signature-256": sign(raw, env.WA_APP_SECRET!) } });
    if (!r.ok) throw new Error(`The service answered ${r.status}: see \`pnpm local logs\``);
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      const rows = await db.select().from(outbox).where(and(gt(outbox.id, last?.id ?? 0), eq(outbox.to, phone))).orderBy(outbox.id);
      if (!rows.length) continue;
      for (const o of rows) console.log(`${b.name}${o.status === "suppressed" ? " (not sent: shadow or BOT OFF)" : ""}: ${o.payload.body}`);
      return;
    }
    console.log("(no reply within 15 seconds)");
  } finally {
    await closeDb(db);
  }
}

try {
  if (cmd === "up") await up();
  else if (cmd === "say" && args.length >= 3) await say(args[0]!, args[1]!, args.slice(2).join(" "));
  else if (cmd === "biz") {
    loadLocal();
    run("pnpm", ["-s", "biz", ...args], { ...process.env, ENV_FILE: ENV });
  } else if (cmd === "db" && args[0]) console.log(await createDatabase(loadLocal().CONTROL_DATABASE_URL, args[0]));
  else if (cmd === "logs") compose("logs", "--tail", "100", "-f", "app");
  else if (cmd === "down") compose("down");
  else throw new Error("usage: pnpm local up | say <slug> <phone> <text> | biz ... | db <name> | logs | down");
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
