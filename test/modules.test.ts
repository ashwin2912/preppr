import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/modules";
import { testEnv } from "./helpers";

const load = (e: Record<string, string | undefined>) => loadConfig(e as unknown as NodeJS.ProcessEnv);
const names = (e: Record<string, string | undefined>) => load(e).modules.map((m) => m.name);

const { OWNER_NUMBERS: _o, AREAS: _a, ...noKitchen } = testEnv;
const store = { SHOPIFY_SHOP: "acme.myshopify.com", SHOPIFY_WEBHOOK_SECRET: "s", STORE_NAME: "Acme", STORE_NUMBERS: "+12015550150" };

describe("module settings", () => {
  it("turns on each module whose settings are present, in claim order", () => {
    expect(names(testEnv)).toEqual(["kitchen"]);
    expect(names({ ...testEnv, ...store })).toEqual(["kitchen", "shopify"]);
    expect(names({ ...noKitchen, ...store })).toEqual(["shopify"]);
  });

  it("keeps today's kitchen settings in cfg", () => {
    const cfg = load(testEnv);
    expect(cfg.ownerNumbers).toEqual([testEnv.OWNER_NUMBERS]);
    expect(cfg.areas).toEqual(["Journal Square", "Newport", "Heights"]);
    expect(cfg.kitchenName).toBe("Test Tiffin");
    expect(cfg.businessName).toBe("Test Tiffin");
    expect(cfg.shopify).toBeUndefined();
  });

  it("a store-only deployment needs no OWNER_NUMBERS or AREAS", () => {
    const cfg = load({ ...noKitchen, ...store });
    expect(cfg.ownerNumbers).toBeUndefined();
    expect(cfg.shopify?.numbers).toEqual(["+12015550150"]);
  });

  it("refuses half a kitchen, no module at all, and MODULES it can't satisfy", () => {
    expect(() => load({ ...noKitchen, AREAS: "Heights" })).toThrow(/OWNER_NUMBERS/);
    expect(() => load({ ...noKitchen, OWNER_NUMBERS: testEnv.OWNER_NUMBERS })).toThrow(/AREAS/);
    expect(() => load(noKitchen)).toThrow(/No module is on/);
    expect(() => load({ ...noKitchen, ...store, MODULES: "kitchen" })).toThrow(/MODULES lists kitchen/);
    expect(() => load({ ...testEnv, MODULES: "kitchen,bakery" })).toThrow(/unknown module bakery/);
  });

  it("MODULES limits the list to the names given", () => {
    expect(names({ ...testEnv, ...store, MODULES: "shopify" })).toEqual(["shopify"]);
    expect(names({ ...testEnv, ...store, MODULES: "kitchen, shopify" })).toEqual(["kitchen", "shopify"]);
  });
});
