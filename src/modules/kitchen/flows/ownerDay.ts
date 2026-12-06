import { eq } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import type { Ctx } from "../ctx";
import { menus, type Menu } from "../schema";
import { prepTotals } from "../domain/prep";
import { money } from "../domain/order";
import { formatDay, localDate } from "../../../core/lib/time";
import { sendLongText, sendText } from "../../../core/wa/send";
import { broadcastText } from "./catalog";
import { dayOrders, type DayOrder } from "./dayOrders";
import { groupByRoute, matchRoute, NO_ROUTE } from "../domain/routes";
import { normalizePhone } from "../../../core/lib/phone";
import { loadRoutes, routeNames, setCustomerRoute } from "./routes";

/** Day commands for the owner: HOW, WHAT, ORDERS (order-page flow), MESSAGE, ROUTES, ROUTE. */

const NO_MENU = "No menu for today yet. Tell me the dishes, e.g. *today dal, paneer, roti* (or *same as yesterday*).";

async function todayMenu(ctx: Ctx): Promise<Menu | null> {
  const [m] = await ctx.db.select().from(menus).where(eq(menus.date, localDate(ctx.now(), ctx.cfg.tz)));
  return m ?? null;
}

/** Dish names on the menu, sizes folded ("Dal 8oz", "Dal 16oz" -> "Dal"). */
const dishNames = (m: Menu) => [...new Set(m.items.map((i) => (i.size && i.name.endsWith(` ${i.size}`) ? i.name.slice(0, -i.size.length - 1) : i.name)))];

/** Menus set on the kitchen page run to 23:59: no cutoff worth showing. */
const realCutoff = (m: Menu, tz: string) => formatInTimeZone(m.cutoffAt, tz, "HH:mm") !== "23:59";

/** HOW: today at a glance. */
export async function cmdHow(ctx: Ctx, phone: string) {
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  const rs = await dayOrders(ctx.db, m.id);
  const sales = rs.reduce((s, r) => s + r.totalCents, 0);
  const check = rs.filter((r) => r.check.length).length;
  const lines = [
    `*${formatDay(m.date, ctx.cfg.tz)}*`,
    `${rs.length} order${rs.length === 1 ? "" : "s"} · ${money(sales)}`,
    `Menu: ${dishNames(m).join(", ")}`,
  ];
  if (check) lines.push(`⚠️ ${check} order${check === 1 ? "" : "s"} need a look (/app)`);
  await sendText(ctx, phone, lines.join("\n"));
}

/** WHAT: how much of each dish to make. */
export async function cmdWhat(ctx: Ctx, phone: string) {
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  const rows = prepTotals(
    m.items,
    (await dayOrders(ctx.db, m.id)).flatMap((r) => r.lines),
  );
  if (!rows.length) return sendText(ctx, phone, "No orders yet today.");
  await sendText(ctx, phone, `*What to make*\n\n${rows.map((r) => `• ${r.name}: *${r.amount}*${r.detail ? ` (${r.detail})` : ""}`).join("\n")}`);
}

/** ORDERS: today's orders, numbered. */
export async function cmdDayOrders(ctx: Ctx, phone: string) {
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  const rs = await dayOrders(ctx.db, m.id);
  if (!rs.length) return sendText(ctx, phone, "No orders yet today.");
  const groups = groupByRoute(rs, (r) => r.area, routeNames(await loadRoutes(ctx.db, ctx.cfg))).map((g) => {
    const rows = g.items.map((r, i) => {
      const who = r.name ?? r.phone ?? "Someone";
      return `${i + 1}. *${who}*: ${dishes(r)} — ${money(r.totalCents)}${r.note ? `\n   📝 ${r.note}` : ""}${r.check.length ? `\n   ⚠️ ${r.check.join("; ")}` : ""}`;
    });
    return `*${g.route}* (${g.items.length})\n${rows.join("\n")}`;
  });
  const total = rs.reduce((s, r) => s + r.totalCents, 0);
  await sendLongText(ctx, phone, `*Orders today (${rs.length})*\n\n${groups.join("\n\n")}\n\nTotal: ${money(total)}`);
}

const dishes = (r: DayOrder) => r.lines.map((l) => `${l.qty}× ${l.name}`).join(", ") || "⚠️ no dishes matched";
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** ROUTES: orders and sales per delivery route today. */
export async function cmdRoutes(ctx: Ctx, phone: string) {
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  const names = routeNames(await loadRoutes(ctx.db, ctx.cfg));
  const groups = groupByRoute(await dayOrders(ctx.db, m.id), (r) => r.area, names);
  if (!groups.length) return sendText(ctx, phone, "No orders yet today.");
  const lines = groups.map((g) => `• *${g.route}*: ${plural(g.items.length, "order")} · ${money(g.items.reduce((s, r) => s + r.totalCents, 0))}`);
  const none = groups.find((g) => g.route === NO_ROUTE);
  if (none) lines.push("", `Fix "${NO_ROUTE}" on /app, or /route <number> <route>`);
  await sendText(ctx, phone, `*Routes today*\n\n${lines.join("\n")}\n\nDelivery list: /route <name> (${names.join(", ")})`);
}

/**
 * ROUTE <name>: today's delivery list for one route, ready to forward to a driver.
 * ROUTE <number> <name>: put a customer on a route.
 */
export async function cmdRoute(ctx: Ctx, phone: string, arg: string) {
  const names = routeNames(await loadRoutes(ctx.db, ctx.cfg));
  const usage = `Use /route <name> for a delivery list, or /route <number> <name> to move a customer.\nRoutes: ${names.join(", ")}`;
  const [first = "", ...rest] = arg.trim().split(/\s+/);
  const customer = /\d{6,}/.test(first.replace(/\D/g, "")) ? normalizePhone(first) : null;
  if (customer) {
    const route = matchRoute(rest.join(" "), names);
    if (!route) return sendText(ctx, phone, `"${rest.join(" ")}" isn't one of the routes: ${names.join(", ")}`);
    await setCustomerRoute(ctx.db, customer, route, ctx.now());
    return sendText(ctx, phone, `${customer} is on *${route}* now.`);
  }
  if (!arg.trim()) return sendText(ctx, phone, usage);
  const none = /^(none|no route|unassigned)$/i.test(arg.trim());
  const route = none ? NO_ROUTE : matchRoute(arg, names);
  if (!route) return sendText(ctx, phone, `"${arg.trim()}" isn't a route. ${usage}`);
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  const list = groupByRoute(await dayOrders(ctx.db, m.id), (r) => r.area, names).find((g) => g.route === route)?.items ?? [];
  if (!list.length) return sendText(ctx, phone, `No orders on ${route} today.`);
  const rows = [...list]
    .sort((a, b) => (a.address ?? "").localeCompare(b.address ?? ""))
    .map(
      (r, i) =>
        `${i + 1}. *${r.name ?? r.phone ?? "Someone"}*\n   ${dishes(r)}` +
        (r.address ? `\n   📍 ${r.address}` : "") +
        (r.phone ? `\n   📞 ${r.phone}` : "") +
        (r.note ? `\n   📝 ${r.note}` : ""),
    );
  await sendLongText(ctx, phone, `*${route} — ${formatDay(m.date, ctx.cfg.tz)}* (${plural(list.length, "order")})\n\n${rows.join("\n\n")}`);
}

/** MESSAGE: today's broadcast, ready to forward. */
export async function cmdMessage(ctx: Ctx, phone: string) {
  const m = await todayMenu(ctx);
  if (!m) return sendText(ctx, phone, NO_MENU);
  await sendText(ctx, phone, broadcastText(m, ctx.cfg, realCutoff(m, ctx.cfg.tz)));
}
