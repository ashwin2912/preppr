import { randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { closeDb, connectPglite, connectPostgres, type DB } from "../core/db/client";
import { seal, unseal } from "../core/lib/sealed";
import { businesses, type Business } from "./schema";
import { isSecretKey, isSettingKey, mergeEnv, type HostConfig } from "./settings";

const MIGRATIONS = process.env.CONTROL_MIGRATIONS_DIR ?? `${process.cwd()}/drizzle-control`;

/** The control database, migrated. No URL = in memory (tests). */
export const connectControl = (url?: string): Promise<DB> =>
  url ? connectPostgres(url, true, { max: 4, connectTimeoutMs: 15_000, migrations: MIGRATIONS }) : connectPglite(MIGRATIONS);
export { closeDb };

const RESERVED = new Set(["www", "api", "app", "admin", "mail", "host"]);
export function checkSlug(slug: string) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/.test(slug) || RESERVED.has(slug)) throw new Error(`Bad name "${slug}": 2-32 of a-z, 0-9 and -, and not ${[...RESERVED].join(", ")}`);
}

// Bound to the business and the setting, so a sealed value can't be moved to another row.
const purpose = (slug: string, key: string) => `business:${slug}:${key}`;

export const listBusinesses = (db: DB) => db.select().from(businesses).orderBy(asc(businesses.slug));

export async function getBusiness(db: DB, slug: string): Promise<Business> {
  const [b] = await db.select().from(businesses).where(eq(businesses.slug, slug));
  if (!b) throw new Error(`No business "${slug}"`);
  return b;
}

/** Created paused and in shadow mode, with its own random JOB_SECRET and ADMIN_SECRET. */
export async function addBusiness(db: DB, secretsKey: string, b: { slug: string; name: string }, now: Date): Promise<Business> {
  checkSlug(b.slug);
  const fresh = () => randomBytes(32).toString("base64url");
  const secrets = Object.fromEntries(["JOB_SECRET", "ADMIN_SECRET"].map((k) => [k, seal(secretsKey, purpose(b.slug, k), fresh())]));
  const rows = await db
    .insert(businesses)
    .values({ slug: b.slug, name: b.name, settings: { KITCHEN_NAME: b.name, BOT_MODE: "shadow" }, secrets, createdAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning();
  if (!rows[0]) throw new Error(`"${b.slug}" already exists`);
  return rows[0];
}

/** Set plain settings; an empty value removes one. WA_PHONE_NUMBER_ID and WA_WABA_ID are how webhooks are routed. */
export async function setSettings(db: DB, slug: string, values: Record<string, string>, now: Date): Promise<void> {
  const b = await getBusiness(db, slug);
  const settings = { ...b.settings };
  let { phoneNumberId, wabaId } = b;
  for (const [k, v] of Object.entries(values)) {
    if (isSecretKey(k)) throw new Error(`${k} is a secret: use "secret", which reads it from stdin`);
    if (k === "WA_PHONE_NUMBER_ID" || k === "WA_WABA_ID") {
      if (v && !/^\d+$/.test(v)) throw new Error(`${k} is digits only (Meta's id, not the phone number)`);
      if (k === "WA_WABA_ID") wabaId = v || null;
      else phoneNumberId = v || null;
    } else if (!isSettingKey(k)) throw new Error(`Unknown setting ${k}`);
    else if (v) settings[k] = v;
    else delete settings[k];
  }
  await db.update(businesses).set({ settings, phoneNumberId, wabaId, updatedAt: now }).where(eq(businesses.slug, slug));
}

export async function setSecret(db: DB, secretsKey: string, slug: string, key: string, value: string, now: Date): Promise<void> {
  if (!isSecretKey(key)) throw new Error(`${key} is not a secret setting`);
  const b = await getBusiness(db, slug);
  const secrets = { ...b.secrets };
  if (value) secrets[key] = seal(secretsKey, purpose(slug, key), value);
  else delete secrets[key];
  await db.update(businesses).set({ secrets, updatedAt: now }).where(eq(businesses.slug, slug));
}

export async function setStatus(db: DB, slug: string, status: Business["status"], now: Date): Promise<void> {
  await getBusiness(db, slug);
  await db.update(businesses).set({ status, updatedAt: now }).where(eq(businesses.slug, slug));
}

/** The environment this business runs with. Throws if a secret can't be opened or a required one is missing. */
export function businessEnv(b: Business, host: HostConfig, hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const own: Record<string, string> = { ...b.settings };
  for (const [k, blob] of Object.entries(b.secrets)) {
    const v = unseal(host.SECRETS_KEY, purpose(b.slug, k), blob);
    if (v === null) throw new Error(`Can't open ${k}: SECRETS_KEY is not the one it was saved with`);
    own[k] = v;
  }
  if (b.phoneNumberId) own.WA_PHONE_NUMBER_ID = b.phoneNumberId;
  if (b.wabaId) own.WA_WABA_ID = b.wabaId;
  own.PUBLIC_URL ||= `https://${b.slug}.${host.HOST_DOMAIN}`;
  own.BUSINESS_ID = b.slug;
  // Without one the app would quietly use an in-memory database.
  if (!own.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  return mergeEnv(hostEnv, own);
}

/** Same server and database, whatever the user, options or Neon pooler suffix. */
export function databaseId(url: string): string {
  const u = new URL(url);
  return `${u.hostname.toLowerCase().replace("-pooler.", ".")}:${u.port || "5432"}${u.pathname}`;
}
