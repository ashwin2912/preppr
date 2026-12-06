import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { customers, orders } from "../src/modules/kitchen/schema";
import { formatRouteLines, groupByRoute, matchRoute, parseRouteLines, routeFor } from "../src/modules/kitchen/domain/routes";
import { saveRoutes } from "../src/modules/kitchen/flows/routes";
import { harness, OWNER } from "./helpers";

const ROUTES = parseRouteLines("North: 08817, 08820, Edison\nSouth: 08854, Piscataway\nCity").routes;

describe("route map", () => {
  it("parses editor lines and round-trips them", () => {
    expect(ROUTES).toEqual([
      { name: "North", zips: ["08817", "08820"], towns: ["Edison"] },
      { name: "South", zips: ["08854"], towns: ["Piscataway"] },
      { name: "City", zips: [], towns: [] },
    ]);
    expect(parseRouteLines(formatRouteLines(ROUTES)).routes).toEqual(ROUTES);
    expect(parseRouteLines("North: 0881\nnorth: 08817").errors).toHaveLength(2);
  });

  it("picks the route from the zip (not the house number), then the town", () => {
    expect(routeFor("12345 Oak St Apt 4B, Edison NJ 08817", ROUTES)).toBe("North");
    expect(routeFor("10854 Main St, Piscataway, NJ 08854-1234", ROUTES)).toBe("South");
    expect(routeFor("4 Elm Rd, Piscataway NJ", ROUTES)).toBe("South");
    expect(routeFor("4 Elm Rd, Edisonville NJ", ROUTES)).toBeNull();
    expect(routeFor("4 Elm Rd, Hoboken NJ 07030", ROUTES)).toBeNull();
    expect(routeFor("4 Elm Rd, Edison, Piscataway", ROUTES)).toBeNull(); // two towns: ask the owner
    expect(routeFor(null, ROUTES)).toBeNull();
  });

  it("matches route names and groups in route order with No route last", () => {
    expect(matchRoute("nor", ["North", "South"])).toBe("North");
    expect(matchRoute("o", ["North", "South"])).toBeNull();
    const g = groupByRoute([{ a: "south" }, { a: null }, { a: "North" }, { a: "Mars" }], (x) => x.a, ["North", "South"]);
    expect(g.map((x) => [x.route, x.items.length])).toEqual([["North", 1], ["South", 1], ["No route", 2]]);
  });
});

describe("routes in the chat bot", () => {
  const ALICE = "+12015550001";
  const BOB = "+12015550002";

  it("asks new customers for the full address and gives them a route from it", async () => {
    const h = await harness();
    await saveRoutes(h.db, ROUTES, h.clock.now);
    await h.publishMenu();
    await h.say(ALICE, "Order");
    expect(h.texts(await h.say(ALICE, "Alice"))).toContain("full delivery address");
    expect(h.texts(await h.say(ALICE, "Oak St"))).toContain("house/building number");
    expect(h.texts(await h.say(ALICE, "12 Oak St Apt 4B, Edison NJ 08817"))).toContain("You're all set");
    const [c] = await h.db.select().from(customers).where(eq(customers.phone, ALICE));
    expect(c).toMatchObject({ area: "North", addressNote: "12 Oak St Apt 4B, Edison NJ 08817" });

    // No match: still orders, lands under "No route".
    await h.say(BOB, "Order");
    await h.say(BOB, "Bob");
    await h.say(BOB, "9 River Rd, Hoboken NJ 07030");
    for (const [who, text] of [[ALICE, "2 dal"], [BOB, "3 roti"]] as const) {
      const [confirm] = h.buttonsOf(await h.say(who, text));
      await h.say(who, { replyId: confirm!.id });
    }
    expect(await h.db.select().from(orders)).toHaveLength(2);

    const routes = h.texts(await h.say(OWNER, "/routes"));
    expect(routes).toContain("*North*: 1 order · $12.00");
    expect(routes).toContain("*No route*: 1 order");

    const list = h.texts(await h.say(OWNER, "/route north"));
    expect(list).toContain("*North —");
    expect(list).toContain("📍 12 Oak St Apt 4B, Edison NJ 08817");
    expect(list).toContain(`📞 ${ALICE}`);
    expect(list).not.toContain("Bob");

    expect(h.texts(await h.say(OWNER, `/route ${BOB} Mars`))).toContain("isn't one of the routes");
    expect(h.texts(await h.say(OWNER, `/route ${BOB} south`))).toContain("on *South* now");
    expect(h.texts(await h.say(OWNER, "/route South"))).toContain("Bob");
    expect(h.texts(await h.say(OWNER, "ORDERS"))).toMatch(/\*North\* \(1\)[\s\S]*\*South\* \(1\)/);
  });

  it("keeps the area picker until routes have zips or towns", async () => {
    const h = await harness();
    await h.publishMenu();
    await h.say(ALICE, "Order");
    expect(h.buttonsOf(await h.say(ALICE, "Alice")).map((b) => b.title)).toEqual(["Journal Square", "Newport", "Heights"]);
  });

  it("saving routes fills in customers that have none, never ones set by hand", async () => {
    const h = await harness();
    await h.db.insert(customers).values([
      { phone: ALICE, name: "Alice", addressNote: "1 A St, Edison 08817" },
      { phone: BOB, name: "Bob", area: "City", addressNote: "1 B St, Edison 08817" },
    ]);
    expect(await saveRoutes(h.db, ROUTES, h.clock.now)).toBe(1);
    const all = await h.db.select().from(customers).orderBy(customers.phone);
    expect(all.map((c) => c.area)).toEqual(["North", "City"]);
  });
});
