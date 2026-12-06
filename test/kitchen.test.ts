import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { customers, menus, orders, products } from "../src/modules/kitchen/schema";
import { prepTotals } from "../src/modules/kitchen/domain/prep";
import { saveRoutes } from "../src/modules/kitchen/flows/routes";
import { parseRouteLines } from "../src/modules/kitchen/domain/routes";
import { productFromForm } from "../src/modules/kitchen/admin/kitchen";
import { harness, OWNER } from "./helpers";

type H = Awaited<ReturnType<typeof harness>>;

/** Owner sends /app, opens the link; returns the session cookie. */
async function login(h: H) {
  const out = await h.say(OWNER, "/app");
  expect(out[0]!.body).toContain("30 days");
  const link = out[0]!.body.match(/https:\/\/preppr\.test(\/admin\?\S+)/)![1]!;
  const res = await h.app.request(link);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/admin/kitchen");
  const cookie = res.headers.get("set-cookie")!;
  expect(Number(cookie.match(/Max-Age=(\d+)/)![1])).toBeGreaterThan(29 * 24 * 3600);
  return cookie.split(";")[0]!;
}

const get = (h: H, path: string, cookie?: string) => h.app.request(path, { headers: cookie ? { cookie } : {} });
function post(h: H, path: string, cookie: string, fields: [string, string][], origin = "https://preppr.test", extra: Record<string, string> = {}) {
  return h.app.request(`https://preppr.test${path}`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded", ...extra },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("product form parsing", () => {
  it("reads sizes, a single price, and refuses bad input", () => {
    expect(productFromForm({ name: "Dal", label_0: "8oz", price_0: "6", label_1: "16oz", price_1: "$10.50" })).toEqual({
      name: "Dal",
      sizes: [
        { label: "8oz", price_cents: 600 },
        { label: "16oz", price_cents: 1050 },
      ],
    });
    expect(productFromForm({ name: "Roti", label_0: "", price_0: "1" })).toEqual({ name: "Roti", sizes: [{ label: "each", price_cents: 100 }] });
    expect(productFromForm({ name: "Dal", label_0: "8oz", price_0: "six" })).toHaveProperty("error");
    expect(productFromForm({ name: "", price_0: "1" })).toHaveProperty("error");
    expect(productFromForm({ name: "Dal" })).toHaveProperty("error");
    expect(productFromForm({ name: "Dal", label_0: "8oz", price_0: "6", label_1: "8OZ", price_1: "7" })).toHaveProperty("error");
  });
});

describe("kitchen page", () => {
  it("needs the /app link", async () => {
    const h = await harness();
    expect((await get(h, "/admin/kitchen")).status).toBe(401);
    expect((await post(h, "/admin/kitchen/p", "preppr_admin=bogus", [["name", "Dal"]])).status).toBe(401);
  });

  it("adds, edits and removes dishes; WhatsApp numbering matches", async () => {
    const h = await harness();
    const cookie = await login(h);
    let res = await post(h, "/admin/kitchen/p", cookie, [["name", "Dal Makhani"], ["label_0", "8oz"], ["price_0", "6"], ["label_1", "16oz"], ["price_1", "10"]]);
    expect(res.status).toBe(303);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Roti"], ["price_0", "1"]]);
    const html = await (await get(h, "/admin/kitchen/products", cookie)).text();
    expect(html).toContain("Dal Makhani");
    expect(html).toContain("8oz $6 · 16oz $10");
    expect(h.texts(await h.say(OWNER, "/products"))).toContain("2. Roti — $1 each");

    // Duplicate name is refused; editing keeps the id.
    res = await post(h, "/admin/kitchen/p", cookie, [["name", "roti"], ["price_0", "2"]]);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("already have a dish called Roti");
    const [dal] = await h.db.select().from(products).where(eq(products.name, "Dal Makhani"));
    await post(h, `/admin/kitchen/p/${dal!.id}`, cookie, [["name", "Dal Makhani"], ["label_0", "8oz"], ["price_0", "7"]]);
    expect((await h.db.select().from(products).where(eq(products.id, dal!.id)))[0]!.sizes).toEqual([{ label: "8oz", price_cents: 700 }]);

    await post(h, `/admin/kitchen/p/${dal!.id}/remove`, cookie, []);
    expect(h.texts(await h.say(OWNER, "/products"))).not.toContain("Dal");
  });

  it("refuses posts from another site", async () => {
    const h = await harness();
    const cookie = await login(h);
    const res = await post(h, "/admin/kitchen/p", cookie, [["name", "Dal"], ["price_0", "6"]], "https://evil.example");
    expect(res.status).toBe(401);
    const cross = await post(h, "/admin/kitchen/p", cookie, [["name", "Dal"], ["price_0", "6"]], "null", { "sec-fetch-site": "cross-site" });
    expect(cross.status).toBe(401);
    expect(await h.db.select().from(products)).toHaveLength(0);
  });

  it("accepts a real browser post that sends Origin: null (same-origin per Sec-Fetch-Site)", async () => {
    const h = await harness();
    const cookie = await login(h);
    const res = await post(h, "/admin/kitchen/p", cookie, [["name", "Dal"], ["price_0", "6"]], "null", { "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(303);
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    expect(await h.db.select().from(products)).toHaveLength(1);
  });

  it("publishes a menu from ticked sizes with a cutoff and shows the broadcast", async () => {
    const h = await harness();
    const cookie = await login(h);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Dal"], ["label_0", "8oz"], ["price_0", "6"], ["label_1", "16oz"], ["price_1", "10"]]);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Roti"], ["price_0", "1"]]);
    const [dal, roti] = await h.db.select().from(products).orderBy(products.id);

    let res = await post(h, "/admin/kitchen/menu", cookie, [["s", `${dal!.id}:1`], ["cutoff", "07:00"]]);
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("already passed");
    res = await post(h, "/admin/kitchen/menu", cookie, [["s", `${dal!.id}:1`], ["s", `${roti!.id}:0`], ["cutoff", "11:15"]]);
    expect(res.status).toBe(303);
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Orders open until 11:15 AM");
    const [m] = await h.db.select().from(menus);
    expect(m!.status).toBe("active");
    expect(m!.items.map((i) => i.name)).toEqual(["Dal 16oz", "Roti"]);

    const html = await (await get(h, "/admin/kitchen", cookie)).text();
    expect(html).toContain("Order by 11:15 AM");
    expect(html).toContain("wa.me/");
    expect(html).toContain("2 items on the menu");
    expect(html).toContain(`href="/admin/kitchen/menu">Edit</a>`);
    expect(html).toContain("Send today's broadcast");
    expect(html.indexOf("items on the menu")).toBeLessThan(html.indexOf("Send today's broadcast"));
    expect(html.indexOf("Send today's broadcast")).toBeLessThan(html.indexOf("orders</span>"));
    expect(h.texts(await h.say(OWNER, "/message"))).toContain("Order by 11:15 AM");
  });

  it("won't save a menu with nothing ticked; Edit shows today's dishes ticked", async () => {
    const h = await harness(); // 8:00 AM ET
    const cookie = await login(h);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Roti"], ["price_0", "1"]]);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Kheer"], ["price_0", "4"]]);
    const res = await post(h, "/admin/kitchen/menu", cookie, []);
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Tick at least one");
    expect(await h.db.select().from(menus)).toHaveLength(0);

    const [roti] = await h.db.select().from(products).where(eq(products.name, "Roti"));
    await post(h, "/admin/kitchen/menu", cookie, [["s", `${roti!.id}:0`]]);
    const picker = await (await get(h, "/admin/kitchen/menu", cookie)).text();
    expect(picker).toContain(`value="${roti!.id}:0" checked`);
    expect(picker).toContain('name="cutoff" value="10:30"');
    const [m] = await h.db.select().from(menus);
    expect(m!.status).toBe("active");
  });

  it("accepts /menu 1,2 on WhatsApp", async () => {
    const h = await harness();
    const cookie = await login(h);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Dal"], ["price_0", "6"]]);
    await post(h, "/admin/kitchen/p", cookie, [["name", "Roti"], ["price_0", "1"]]);
    const preview = await h.say(OWNER, "/menu 1,2");
    expect(h.buttonsOf(preview).map((b) => b.title)).toEqual(["Publish", "Edit"]);
  });
});

const ALICE = "+12015550001";
const BOB = "+12015550002";

/** Menu by chat, two customers ordered by chat; Alice on Newport, Bob on no route. */
async function dayWithOrders() {
  const h = await harness();
  const cookie = await login(h);
  await saveRoutes(h.db, parseRouteLines("Newport: 07310\nHeights: 07307").routes, h.clock.now);
  await h.publishMenu();
  for (const [who, name, address, text] of [
    [ALICE, "Alice", "12 River Dr, Jersey City NJ 07310", "2 dal, 3 roti"],
    [BOB, "Bob", "9 Main St, Hoboken NJ 07030", "1 paneer"],
  ] as const) {
    await h.say(who, "Order");
    await h.say(who, name);
    await h.say(who, address);
    const [confirm] = h.buttonsOf(await h.say(who, text));
    await h.say(who, { replyId: confirm!.id });
  }
  return { h, cookie };
}

describe("today view", () => {
  it("without a menu, only offers to create one", async () => {
    const h = await harness();
    const cookie = await login(h);
    let html = await (await get(h, "/admin/kitchen", cookie)).text();
    expect(html).toContain("Add your first dish");
    await post(h, "/admin/kitchen/p", cookie, [["name", "Roti"], ["price_0", "1"]]);
    html = await (await get(h, "/admin/kitchen", cookie)).text();
    expect(html).toContain("Create today's menu");
    expect(html).toContain('class="off"');
  });

  it("shows chat orders by route with totals and what to make", async () => {
    const { h, cookie } = await dayWithOrders();
    const html = await (await get(h, "/admin/kitchen", cookie)).text();
    expect(html).toContain("<b>2</b><span>orders</span>");
    expect(html).toContain("$22.00"); // 2×6 + 3×1 + 7
    expect(html).toContain("Orders by route (2)");
    expect(html.indexOf("Newport (1)")).toBeLessThan(html.indexOf("No route (1)"));
    expect(html).toContain(`href="tel:${ALICE}"`);
    expect(html).toContain("12 River Dr, Jersey City NJ 07310");
    expect(html).toContain("WhatsApp");
  });

  it("answers /how, /what, /orders and /message on WhatsApp", async () => {
    const { h } = await dayWithOrders();
    const how = h.texts(await h.say(OWNER, "/how"));
    expect(how).toContain("2 orders · $22.00");
    expect(how).toContain("Menu: Dal Makhani");
    expect(h.texts(await h.say(OWNER, "what"))).toContain("Dal Makhani: *2*");
    const orders = h.texts(await h.say(OWNER, "/orders"));
    expect(orders).toMatch(/\*Newport\* \(1\)\n✅ Alice: 2 Dal Makhani/);
    expect(orders).toContain("*No route* (1)");
    expect(h.texts(await h.say(OWNER, "/message"))).toContain("wa.me/");
  });

  it("says there's no menu yet", async () => {
    const h = await harness();
    for (const cmd of ["/how", "/what", "/message"]) expect(h.texts(await h.say(OWNER, cmd))).toContain("No menu for today yet");
  });
});

describe("prep totals", () => {
  it("adds up units, counts other sizes and plain dishes", () => {
    const items = [
      { id: "i1", name: "Dal 8oz", price_cents: 600, aliases: [], product_id: 1, size: "8oz" },
      { id: "i2", name: "Dal 16oz", price_cents: 1000, aliases: [], product_id: 1, size: "16oz" },
      { id: "i3", name: "Roti", price_cents: 100, aliases: [], product_id: 2, size: "each" },
      { id: "i4", name: "Biryani Half", price_cents: 800, aliases: [], product_id: 3, size: "Half" },
      { id: "i5", name: "Biryani Full", price_cents: 1400, aliases: [], product_id: 3, size: "Full" },
    ];
    const line = (item_id: string, qty: number) => ({ item_id, name: "", qty, unit_cents: 0, note: null });
    expect(prepTotals(items, [line("i1", 5), line("i2", 1), line("i3", 10), line("i4", 2), line("i5", 1), line("i1", 1)])).toEqual([
      { name: "Dal", amount: "64 oz", detail: "6× 8oz, 1× 16oz" },
      { name: "Roti", amount: "10", detail: "" },
      { name: "Biryani", amount: "3", detail: "2× Half, 1× Full" },
    ]);
  });
});

describe("routes on the kitchen page", () => {
  it("saves routes, rejects bad lines, and moves an order's customer", async () => {
    const { h, cookie } = await dayWithOrders();
    let res = await post(h, "/admin/kitchen/routes", cookie, [["routes", "North: 08817\nNorth: 1"]]);
    expect(res.status).toBe(400);
    res = await post(h, "/admin/kitchen/routes", cookie, [["routes", "Newport: 07310\nHeights: 07307\nHoboken: 07030"]]);
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("1 customer got a route");
    expect(await (await get(h, "/admin/kitchen/routes", cookie)).text()).toContain("Hoboken: 07030");
    expect((await h.db.select().from(customers).where(eq(customers.phone, BOB)))[0]!.area).toBe("Hoboken");

    const [bob] = await h.db.select().from(orders).where(eq(orders.customerPhone, BOB));
    res = await post(h, `/admin/kitchen/o/o:${bob!.id}/route`, cookie, [["route", "Heights"], ["back", "/admin/kitchen"]]);
    expect(res.status).toBe(303);
    expect((await h.db.select().from(customers).where(eq(customers.phone, BOB)))[0]!.area).toBe("Heights");
    const html = await (await get(h, "/admin/kitchen", cookie)).text();
    expect(html).toContain("Heights (1)");
    expect(html).not.toContain("No route (1)");

    res = await post(h, `/admin/kitchen/o/o:${bob!.id}/route`, cookie, [["route", "Mars"]]);
    expect(res.headers.get("location")).toContain("err=");
    res = await post(h, `/admin/kitchen/customers/${encodeURIComponent(ALICE)}/route`, cookie, [["route", "Heights"]], "https://evil.test");
    expect(res.status).toBe(401);
  });
});
