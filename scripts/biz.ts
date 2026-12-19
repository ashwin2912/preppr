/**
 * Manage the businesses a multi-business host runs (docs/multi-business.md).
 * Needs CONTROL_DATABASE_URL, SECRETS_KEY and the host's other settings.
 *
 *   pnpm biz list
 *   pnpm biz add <slug> <name>
 *   pnpm biz show <slug>                     settings, and which secrets are set (never their values)
 *   pnpm biz set <slug> KEY=value ...        KEY= removes it
 *   pnpm biz secret <slug> KEY               value from stdin (typed, or < file); empty removes it
 *   pnpm biz activate <slug> | pause <slug>
 *   pnpm biz check <slug>                    key, webhook, templates, database
 *   pnpm biz run <slug> scripts/<name>.ts [args]   any wa:* script, as that business
 *
 * The running host picks changes up within 30 seconds.
 */
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { loadDotEnv } from "../src/core/lib/env";
import { addBusiness, businessEnv, closeDb, connectControl, getBusiness, listBusinesses, setSecret, setSettings, setStatus } from "../src/host/registry";
import { loadHostConfig } from "../src/host/settings";
import { loadConfig } from "../src/modules";
import { moduleServices } from "../src/modules/services";

/** Typed without echo, or piped in. */
async function readSecret(): Promise<string> {
  if (!process.stdin.isTTY) {
    let s = "";
    for await (const chunk of process.stdin) s += chunk;
    return s.trim();
  }
  process.stderr.write("Value (hidden): ");
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, cb) => cb() }), terminal: true });
  const v = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stderr.write("\n");
  return v.trim();
}

loadDotEnv();
const host = loadHostConfig(process.env);
const [cmd, slug, ...rest] = process.argv.slice(2);
const db = await connectControl(host.CONTROL_DATABASE_URL);
const now = new Date();
let code = 0;

/** Run a script with only this business's environment: nothing from our shell or .env. */
async function runAs(name: string, script: string, args: string[]): Promise<number> {
  const env = businessEnv(await getBusiness(db, name), host, process.env);
  const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env, ENV_FILE: "/dev/null" } as unknown as NodeJS.ProcessEnv });
  return r.status ?? 1;
}

try {
  if (cmd === "list") {
    for (const b of await listBusinesses(db)) console.log(`${b.slug.padEnd(20)} ${b.status.padEnd(7)} ${(b.settings.BOT_MODE ?? "live").padEnd(7)} ${b.phoneNumberId ?? "no number"}  ${b.name}`);
  } else if (!cmd || !slug) {
    throw new Error("usage: pnpm biz list | add | show | set | secret | activate | pause | check | run (see scripts/biz.ts)");
  } else if (cmd === "add") {
    if (!rest.length) throw new Error("usage: pnpm biz add <slug> <name>");
    await addBusiness(db, host.SECRETS_KEY, { slug, name: rest.join(" ") }, now);
    console.log(`Added ${slug}: paused, BOT_MODE=shadow. Next: set its settings and secrets, then activate.`);
  } else if (cmd === "show") {
    const b = await getBusiness(db, slug);
    console.log(`${b.slug} · ${b.name} · ${b.status}\nWA_PHONE_NUMBER_ID=${b.phoneNumberId ?? ""}\nWA_WABA_ID=${b.wabaId ?? ""}`);
    for (const [k, v] of Object.entries(b.settings).sort()) console.log(`${k}=${v}`);
    console.log(`secrets set: ${Object.keys(b.secrets).sort().join(", ")}`);
  } else if (cmd === "set") {
    const pairs = rest.map((p) => {
      const i = p.indexOf("=");
      if (i < 1) throw new Error(`Not KEY=value: ${p}`);
      return [p.slice(0, i), p.slice(i + 1)] as const;
    });
    if (!pairs.length) throw new Error("usage: pnpm biz set <slug> KEY=value ...");
    await setSettings(db, slug, Object.fromEntries(pairs), now);
    console.log(`Saved ${pairs.map(([k]) => k).join(", ")}`);
  } else if (cmd === "secret") {
    if (rest.length !== 1) throw new Error("usage: pnpm biz secret <slug> KEY   (the value is read from stdin, never from the command)");
    const v = await readSecret();
    await setSecret(db, host.SECRETS_KEY, slug, rest[0]!, v, now);
    console.log(`${rest[0]} ${v ? "saved" : "removed"}`);
  } else if (cmd === "activate") {
    // Find a bad setting here rather than in the host's log.
    const env = businessEnv(await getBusiness(db, slug), host, process.env) as unknown as NodeJS.ProcessEnv;
    const cfg = loadConfig(env);
    moduleServices(cfg, env);
    await setStatus(db, slug, "active", now);
    console.log(`${slug} is active: ${cfg.modules.map((m) => m.name).join(", ")}, BOT_MODE=${cfg.botMode}, ${cfg.publicUrl}`);
  } else if (cmd === "pause") {
    await setStatus(db, slug, "paused", now);
    console.log(`${slug} is paused. Its webhooks are held; those under 24 hours old are handled when it's active again.`);
  } else if (cmd === "check") code = await runAs(slug, "scripts/wa-check.ts", []);
  else if (cmd === "run") {
    if (!/^scripts\/[\w-]+\.ts$/.test(rest[0] ?? "")) throw new Error("usage: pnpm biz run <slug> scripts/<name>.ts [args]");
    code = await runAs(slug, rest[0]!, rest.slice(1));
  } else throw new Error(`Unknown command ${cmd}`);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  code = 1;
}
await closeDb(db);
process.exit(code);
