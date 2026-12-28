import { randomBytes } from "node:crypto";
import { and, count, desc, eq, gte } from "drizzle-orm";
import type { Q } from "../../core/db/client";
import { teamBusinesses, teamPeople } from "./schema";

/**
 * The directory: which businesses exist and who is on each team. Like the
 * brain, it sits behind an interface: today it's kept in this database
 * (`local`); the Vybd app can keep it later (an HTTP directory), and the
 * signup flow, commands and brain events don't change.
 */

export type Role = "owner" | "staff";
export type Business = { id: string; name: string };
export type Membership = { business: Business; role: Role; name: string | null; joinedAt: Date };
export type Person = { phone: string; name: string | null; role: Role };

export interface Directory {
  /** Active memberships of this phone, newest first. */
  membershipsOf(phone: string): Promise<Membership[]>;
  /** New business; the phone becomes its owner. */
  create(input: { name: string; ownerPhone: string; ownerName: string | null }): Promise<{ business: Business; inviteCode: string }>;
  /** Join by invite code. null = no such code. `already` = was on the team. */
  join(code: string, phone: string, name: string | null): Promise<{ business: Business; already: boolean } | null>;
  /** The current invite code, or a new one (the old one stops working). */
  inviteCode(businessId: string, reset?: boolean): Promise<string>;
  people(businessId: string): Promise<Person[]>;
  /** Take someone off the team (removed by an owner, or left). False = they weren't on it. */
  remove(businessId: string, phone: string, how: "removed" | "left"): Promise<boolean>;
  /** Businesses created since `since`, by this phone or by anyone (signup caps). */
  createdSince(since: Date, phone?: string): Promise<number>;
}

// No 0/O, 1/I/L: read aloud or typed from a screenshot without mistakes.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_RE = /^[A-HJKMNP-Z2-9]{6}$/;
export function newCode(): string {
  const bytes = randomBytes(6);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}
const newBusinessId = () => `biz_${randomBytes(9).toString("base64url")}`;

/** Kept in this service's database. `db` is the open transaction of the message being handled. */
export class DbDirectory implements Directory {
  constructor(
    private db: Q,
    private now: () => Date,
  ) {}

  async membershipsOf(phone: string): Promise<Membership[]> {
    const rows = await this.db
      .select({ id: teamBusinesses.id, bname: teamBusinesses.name, role: teamPeople.role, name: teamPeople.name, joinedAt: teamPeople.joinedAt })
      .from(teamPeople)
      .innerJoin(teamBusinesses, eq(teamBusinesses.id, teamPeople.businessId))
      .where(and(eq(teamPeople.phone, phone), eq(teamPeople.status, "active")))
      .orderBy(desc(teamPeople.joinedAt), desc(teamPeople.id));
    return rows.map((r) => ({ business: { id: r.id, name: r.bname }, role: r.role, name: r.name, joinedAt: r.joinedAt }));
  }

  async create(input: { name: string; ownerPhone: string; ownerName: string | null }) {
    const now = this.now();
    const business = { id: newBusinessId(), name: input.name };
    const inviteCode = await this.freeCode();
    await this.db.insert(teamBusinesses).values({ id: business.id, name: business.name, inviteCode, createdBy: input.ownerPhone, createdAt: now, updatedAt: now });
    await this.db.insert(teamPeople).values({ businessId: business.id, phone: input.ownerPhone, name: input.ownerName, role: "owner", joinedAt: now, updatedAt: now });
    return { business, inviteCode };
  }

  async join(code: string, phone: string, name: string | null) {
    const [b] = await this.db.select().from(teamBusinesses).where(eq(teamBusinesses.inviteCode, code.toUpperCase()));
    if (!b) return null;
    const business = { id: b.id, name: b.name };
    const [p] = await this.db
      .select()
      .from(teamPeople)
      .where(and(eq(teamPeople.businessId, b.id), eq(teamPeople.phone, phone)));
    const now = this.now();
    if (p?.status === "active") return { business, already: true };
    if (p) await this.db.update(teamPeople).set({ status: "active", name: name ?? p.name, joinedAt: now, updatedAt: now }).where(eq(teamPeople.id, p.id));
    else await this.db.insert(teamPeople).values({ businessId: b.id, phone, name, role: "staff", joinedAt: now, updatedAt: now });
    return { business, already: false };
  }

  async inviteCode(businessId: string, reset = false) {
    if (!reset) {
      const [b] = await this.db.select({ c: teamBusinesses.inviteCode }).from(teamBusinesses).where(eq(teamBusinesses.id, businessId));
      if (b) return b.c;
    }
    const code = await this.freeCode();
    await this.db.update(teamBusinesses).set({ inviteCode: code, updatedAt: this.now() }).where(eq(teamBusinesses.id, businessId));
    return code;
  }

  async people(businessId: string): Promise<Person[]> {
    const rows = await this.db
      .select({ phone: teamPeople.phone, name: teamPeople.name, role: teamPeople.role })
      .from(teamPeople)
      .where(and(eq(teamPeople.businessId, businessId), eq(teamPeople.status, "active")))
      .orderBy(teamPeople.joinedAt);
    return rows;
  }

  async remove(businessId: string, phone: string, how: "removed" | "left") {
    const out = await this.db
      .update(teamPeople)
      .set({ status: how, updatedAt: this.now() })
      .where(and(eq(teamPeople.businessId, businessId), eq(teamPeople.phone, phone), eq(teamPeople.status, "active")))
      .returning({ id: teamPeople.id });
    return out.length > 0;
  }

  async createdSince(since: Date, phone?: string) {
    const where = phone ? and(gte(teamBusinesses.createdAt, since), eq(teamBusinesses.createdBy, phone)) : gte(teamBusinesses.createdAt, since);
    const [{ n }] = (await this.db.select({ n: count() }).from(teamBusinesses).where(where)) as [{ n: number }];
    return Number(n);
  }

  private async freeCode(): Promise<string> {
    for (;;) {
      const code = newCode();
      const [taken] = await this.db.select({ id: teamBusinesses.id }).from(teamBusinesses).where(eq(teamBusinesses.inviteCode, code));
      if (!taken) return code;
    }
  }
}

/** Every kind of directory. Add one here; TEAM_DIRECTORY picks it. */
const DIRECTORIES = {
  local: (db: Q, now: () => Date): Directory => new DbDirectory(db, now),
} as const;

export type DirectoryKind = keyof typeof DIRECTORIES;
export const DIRECTORY_KINDS = Object.keys(DIRECTORIES) as [DirectoryKind, ...DirectoryKind[]];
export const makeDirectory = (kind: DirectoryKind, db: Q, now: () => Date): Directory => DIRECTORIES[kind](db, now);
