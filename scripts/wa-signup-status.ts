/**
 * What happened during Embedded Signups: each attempt's steps (page and
 * server), Meta's account_update events, and the signups that finished.
 * Prints ids only, never tokens.
 *
 *   ENV_FILE=.env.railway pnpm wa:signup:status            # last 5 attempts
 *   ENV_FILE=.env.railway pnpm wa:signup:status <ref>      # one attempt (the "Ref" on the page)
 */
import { like } from "drizzle-orm";
import { loadConfig } from "../src/modules";
import { connectPostgres } from "../src/core/db/client";
import { kv } from "../src/core/db/schema";
import { loadDotEnv } from "../src/core/lib/env";
import { recentAttempts, stalledSignups, type SignupStep } from "../src/core/signup/trail";
import type { SignupRecord } from "../src/core/signup/routes";

loadDotEnv();
const ref = process.argv[2];
const cfg = loadConfig();
if (!cfg.databaseUrl) {
  console.error("needs DATABASE_URL (run with ENV_FILE=<the server's env file>)");
  process.exit(2);
}
const db = await connectPostgres(cfg.databaseUrl, false);

const BASE = new Set(["at", "attempt", "owner", "from", "stage"]);
const line = (s: SignupStep) => {
  const extra = Object.entries(s)
    .filter(([k, v]) => !BASE.has(k) && v !== null && v !== "" && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return `  ${s.at.slice(11, 19)} ${s.from.padEnd(6)} ${s.stage.padEnd(18)} ${extra}`;
};

const attempts = (await recentAttempts(db, ref ? 1000 : 5)).filter((a) => !ref || a.attempt === ref);
console.log(ref ? `Attempt ${ref}` : "Last signup attempts (newest first)");
if (!attempts.length) console.log("  none");
for (const a of attempts) {
  const last = a.steps.at(-1)!;
  const outcome = a.steps.some((s) => s.stage === "saved") ? "CONNECTED" : a.steps.some((s) => s.stage === "failed") ? "FAILED" : "UNFINISHED";
  console.log(`\n${a.attempt}  ${outcome}  started ${a.steps[0]!.at}  link for ${last.owner}`);
  for (const s of a.steps) console.log(line(s));
}

console.log("\nMeta account_update (WABA shared with our app)");
const meta = await db.select().from(kv).where(like(kv.key, "meta_signup:%"));
if (!meta.length) console.log("  none");
for (const r of meta.sort((a, b) => a.key.localeCompare(b.key))) {
  const v = r.value as { at: string; event: string; wabaId: string; ownerBusinessId: string | null };
  console.log(`  ${v.at}  ${v.event.padEnd(22)} waba ${v.wabaId}  owner business ${v.ownerBusinessId ?? "?"}`);
}

console.log("\nFinished signups (token saved)");
const done = await db.select().from(kv).where(like(kv.key, "signup:%"));
if (!done.length) console.log("  none");
for (const r of done) {
  const v = r.value as SignupRecord;
  console.log(`  ${v.at}  waba ${v.wabaId}  phone_number_id ${v.phoneNumberId}  ${v.verifiedName ?? ""} ${v.displayPhoneNumber ?? ""}  ref ${v.attempt ?? "-"}`);
}

const stalled = await stalledSignups(db, new Date());
if (stalled.length) {
  console.log("\nSTALLED: Meta finished, we have no token (send a new signup link; history sync must run within 24 h)");
  for (const s of stalled) console.log(`  waba ${s.wabaId} since ${s.at}`);
}
process.exit(0);
