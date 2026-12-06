import { and, eq, isNull } from "drizzle-orm";
import type { Q } from "../../../core/db/client";
import { customerDevices, customers, orders, type OrderLine } from "../schema";

/** One order for the owner's views, whichever way it came in. */
export type DayOrder = {
  /** `o:<orders.id>`: what the kitchen page's buttons post. */
  key: string;
  source: "bot" | "page";
  name: string | null;
  phone: string | null;
  area: string | null;
  address: string | null;
  note: string | null;
  lines: OrderLine[];
  totalCents: number;
  createdAt: Date;
  /** Reasons the owner should look at it; empty = fine. */
  check: string[];
  /** Page orders from an untrusted device: the kitchen page offers "trust". */
  canTrust: boolean;
};

/**
 * A menu's live orders for the owner (kitchen page, /how /what /orders):
 * confirmed chat and order-page orders, oldest first.
 */
export async function dayOrders(db: Q, menuId: number): Promise<DayOrder[]> {
  const rows = await db
    .select({ order: orders, customer: customers })
    .from(orders)
    .innerJoin(customers, eq(orders.customerPhone, customers.phone))
    .where(and(eq(orders.menuId, menuId), eq(orders.status, "confirmed")));
  const fromOrders: DayOrder[] = rows.map(({ order: o, customer: c }) => ({
    key: `o:${o.id}`,
    source: o.source,
    name: c.name,
    phone: c.phone,
    area: c.area,
    address: o.address ?? c.addressNote,
    note: o.note,
    lines: o.lines,
    totalCents: o.totalCents,
    createdAt: o.createdAt,
    check: o.flagged ? [o.flagReason ?? "flagged by the parser"] : [],
    canTrust: o.flagged && o.source === "page",
  }));
  return fromOrders.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** The `orders.id` in a kitchen-page key (`o:<id>`), or null. */
export const orderIdOf = (key: string): number | null => {
  const m = key.match(/^o:(\d+)$/);
  return m ? Number(m[1]) : null;
};

/** Owner removes an order from the day. */
export async function cancelDayOrder(db: Q, key: string, now: Date): Promise<boolean> {
  const id = orderIdOf(key);
  if (id === null) return false;
  const r = await db.update(orders).set({ status: "cancelled", updatedAt: now }).where(eq(orders.id, id)).returning({ id: orders.id });
  return r.length > 0;
}

/**
 * Owner vouches for a flagged page order: its flag is cleared and the customer's
 * untrusted devices become trusted (they then see their saved details).
 */
export async function trustDayOrder(db: Q, key: string, now: Date): Promise<boolean> {
  const id = orderIdOf(key);
  if (id === null) return false;
  const [o] = await db
    .update(orders)
    .set({ flagged: false, flagReason: null, updatedAt: now })
    .where(and(eq(orders.id, id), eq(orders.source, "page")))
    .returning();
  if (!o) return false;
  await db
    .update(customerDevices)
    .set({ trusted: true })
    .where(and(eq(customerDevices.customerPhone, o.customerPhone), eq(customerDevices.trusted, false), isNull(customerDevices.revokedAt)));
  return true;
}
