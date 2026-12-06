import { and, eq, isNull, or } from "drizzle-orm";
import type { Config } from "../ctx";
import type { Q } from "../../../core/db/client";
import { kvGet, kvSet } from "../../../core/db/kv";
import { customers } from "../schema";
import { routeFor, type Route } from "../domain/routes";

const KEY = "routes";

/** Saved delivery routes; before the owner saves any, the AREAS names (no zips). */
export async function loadRoutes(db: Q, cfg: Pick<Config, "areas">): Promise<Route[]> {
  const saved = await kvGet<Route[]>(db, KEY);
  return saved?.length ? saved : cfg.areas.map((name) => ({ name, zips: [], towns: [] }));
}

export const routeNames = (routes: Route[]) => routes.map((r) => r.name);

/** Config whose `areas` are the saved route names (summary, ORDERS, AREA, area picker). */
export async function routedCfg<C extends Pick<Config, "areas">>(db: Q, cfg: C): Promise<C> {
  return { ...cfg, areas: routeNames(await loadRoutes(db, cfg)) };
}

/**
 * Save the routes, then give customers with no route one from their address.
 * Routes the owner set by hand are never changed. Returns how many got a route.
 */
export async function saveRoutes(db: Q, routes: Route[], now: Date): Promise<number> {
  await kvSet(db, KEY, routes, now);
  const open = await db
    .select({ phone: customers.phone, address: customers.addressNote })
    .from(customers)
    .where(or(isNull(customers.area), eq(customers.area, "")));
  let n = 0;
  for (const c of open) {
    const area = routeFor(c.address, routes);
    if (!area) continue;
    await db.update(customers).set({ area, updatedAt: now }).where(and(eq(customers.phone, c.phone), or(isNull(customers.area), eq(customers.area, ""))));
    n++;
  }
  return n;
}

/** Owner picks a route for a customer. */
export async function setCustomerRoute(db: Q, phone: string, route: string | null, now: Date) {
  await db.update(customers).set({ area: route, updatedAt: now }).where(eq(customers.phone, phone));
}
