/**
 * Delivery routes. A route is a name plus the zips and towns it covers; a customer's
 * route is stored in `customers.area`. Pure functions: no db.
 */

export type Route = { name: string; zips: string[]; towns: string[] };

const ZIP = /\b(\d{5})(?:-\d{4})?\b/g;
const norm = (s: string) => s.trim().replace(/\s+/g, " ");

/** Routes from the editor text: one per line, `North: 08817, 08820, Edison`. Bad lines are reported. */
export function parseRouteLines(text: string): { routes: Route[]; errors: string[] } {
  const routes: Route[] = [];
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(":");
    const name = norm(i < 0 ? line : line.slice(0, i));
    if (!name || name.length > 40) {
      errors.push(line);
      continue;
    }
    if (routes.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      errors.push(`${line} (same name twice)`);
      continue;
    }
    const zips: string[] = [];
    const towns: string[] = [];
    for (const part of (i < 0 ? "" : line.slice(i + 1)).split(/[,;]/).map(norm).filter(Boolean)) {
      if (/^\d{5}$/.test(part)) zips.push(part);
      else if (/^[\p{L}][\p{L} .'-]*$/u.test(part)) towns.push(part);
      else errors.push(`${name}: "${part}" is not a 5-digit zip or a town`);
    }
    routes.push({ name, zips, towns });
  }
  return { routes, errors };
}

/** Editor text for saved routes (inverse of `parseRouteLines`). */
export const formatRouteLines = (routes: Route[]) =>
  routes.map((r) => (r.zips.length || r.towns.length ? `${r.name}: ${[...r.zips, ...r.towns].join(", ")}` : r.name)).join("\n");

/** True when at least one route covers a zip or town (so an address can pick the route). */
export const routesHaveRules = (routes: Route[]) => routes.some((r) => r.zips.length || r.towns.length);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The route for a delivery address: its zip (the last 5-digit number, since house
 * numbers come first) decides; with no zip match, a town named as a whole word.
 * Null when nothing matches or two routes claim it.
 */
export function routeFor(address: string | null | undefined, routes: Route[]): string | null {
  if (!address) return null;
  const zips = [...address.matchAll(ZIP)].map((m) => m[1]!);
  const zip = zips.at(-1);
  if (zip) {
    const hit = routes.filter((r) => r.zips.includes(zip));
    if (hit.length === 1) return hit[0]!.name;
    if (hit.length > 1) return null;
  }
  const hit = routes.filter((r) => r.towns.some((t) => new RegExp(`(^|[^\\p{L}])${escapeRe(t)}($|[^\\p{L}])`, "iu").test(address)));
  return hit.length === 1 ? hit[0]!.name : null;
}

/** A configured route name for what the owner typed: exact, then unique prefix. */
export function matchRoute(input: string, names: string[]): string | null {
  const s = norm(input).toLowerCase();
  if (!s) return null;
  const exact = names.find((n) => n.toLowerCase() === s);
  if (exact) return exact;
  const pre = names.filter((n) => n.toLowerCase().startsWith(s));
  return pre.length === 1 ? pre[0]! : null;
}

export const NO_ROUTE = "No route";

/** Items grouped by route in the configured order; unknown and empty routes last as "No route". */
export function groupByRoute<T>(items: T[], routeOf: (t: T) => string | null, names: string[]): { route: string; items: T[] }[] {
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const groups = new Map<string, T[]>(names.map((n) => [n, []]));
  const none: T[] = [];
  for (const it of items) {
    const name = lower.get((routeOf(it) ?? "").trim().toLowerCase());
    if (name) groups.get(name)!.push(it);
    else none.push(it);
  }
  const out = [...groups].filter(([, v]) => v.length).map(([route, items]) => ({ route, items }));
  if (none.length) out.push({ route: NO_ROUTE, items: none });
  return out;
}
