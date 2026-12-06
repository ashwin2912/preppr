import type { MenuItem, OrderLine } from "../db/schema";

export type PrepRow = { name: string; amount: string; detail: string };

const UNIT_RE = /^(\d+(?:\.\d+)?)\s*(oz|ml|l|ltr|g|gm|kg|lb|lbs)$/i;

/**
 * How much to make, per dish: sizes with a unit add up ("5×8oz + 1×10oz" -> "50 oz"),
 * other sizes are counted ("3× S, 2× L"), plain dishes are a count ("10").
 */
export function prepTotals(items: MenuItem[], lines: OrderLine[]): PrepRow[] {
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.item_id, (count.get(l.item_id) ?? 0) + l.qty);
  const groups = new Map<string, { name: string; parts: { size: string | undefined; n: number }[] }>();
  for (const i of items) {
    const n = count.get(i.id);
    if (!n) continue;
    const key = i.product_id !== undefined ? `p${i.product_id}` : i.id;
    const name = i.size && i.name.endsWith(` ${i.size}`) ? i.name.slice(0, -i.size.length - 1) : i.name;
    const g = groups.get(key) ?? { name, parts: [] };
    g.parts.push({ size: i.size, n });
    groups.set(key, g);
  }
  return [...groups.values()].map(({ name, parts }) => {
    const units = parts.map((p) => p.size?.match(UNIT_RE));
    const unit = units[0]?.[2]?.toLowerCase();
    const detail = parts.map((p) => (p.size && !/^each$|^per\s/i.test(p.size) ? `${p.n}× ${p.size}` : `${p.n}`)).join(", ");
    if (unit && units.every((u) => u && u[2]!.toLowerCase() === unit)) {
      const total = parts.reduce((s, p, k) => s + p.n * Number(units[k]![1]), 0);
      return { name, amount: `${+total.toFixed(2)} ${unit}`, detail };
    }
    if (parts.length === 1 && (!parts[0]!.size || /^each$|^per\s/i.test(parts[0]!.size))) return { name, amount: String(parts[0]!.n), detail: "" };
    return { name, amount: `${parts.reduce((s, p) => s + p.n, 0)}`, detail };
  });
}
