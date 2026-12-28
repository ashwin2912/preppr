import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kv } from "../src/core/db/schema";
import { setEnvLines } from "../src/core/lib/env";
import { seal, unseal } from "../src/core/lib/sealed";
import { runWatchdog } from "../src/core/jobs/watchdog";
import { readSignupToken, signSignupToken, type SignupRecord } from "../src/core/signup/routes";
import { recentAttempts } from "../src/core/signup/trail";
import { sign } from "../src/core/wa/signature";
import { harness, OWNER } from "./helpers";

type H = Awaited<ReturnType<typeof harness>>;
const FORM = { ORDER_CHANNEL: "page", OWNER_ONLY: "1" };
const ES = { ...FORM, META_APP_ID: "111", ES_CONFIG_ID: "222", ES_APP_SECRET: "es-secret" };

async function login(h: H) {
  const out = await h.say(OWNER, "/app");
  const link = out[0]!.body.match(/https:\/\/preppr\.test(\/admin\?\S+)/)![1]!;
  const res = await h.app.request(link);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

const postForm = (h: H, path: string, cookie: string, origin = "https://preppr.test") =>
  h.app.request(`https://preppr.test${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: "" });

const complete = (h: H, body: Record<string, unknown>) =>
  h.app.request("/signup/complete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Stand-in for Graph: records calls, answers the three signup requests. */
function fakeGraph(fail?: string) {
  const calls: { url: string; method: string; auth: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ url, method: init.method ?? "GET", auth });
    if (fail && url.includes(fail)) return new Response(JSON.stringify({ error: { code: 100, message: "nope" } }), { status: 400 });
    if (url.includes("/oauth/access_token")) return Response.json({ access_token: "biz-token-xyz" });
    if (url.includes("/subscribed_apps")) return Response.json({ success: true });
    return Response.json({ display_phone_number: "+1 201-555-0142", verified_name: "Test Tiffin" });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("sealed values", () => {
  it("round-trips, and refuses a wrong secret, purpose or tampered blob", () => {
    const blob = seal("k1", "p", "hello");
    expect(blob).not.toContain("hello");
    expect(unseal("k1", "p", blob)).toBe("hello");
    expect(unseal("k2", "p", blob)).toBeNull();
    expect(unseal("k1", "q", blob)).toBeNull();
    expect(unseal("k1", "p", blob.slice(0, -2) + "AA")).toBeNull();
    expect(unseal("k1", "p", "junk")).toBeNull();
  });
});

describe("setEnvLines", () => {
  it("replaces keys in place (also commented ones) and appends the rest", () => {
    const out = setEnvLines("A=1\n# WA_TOKEN=\nB=2\n", { WA_TOKEN: "t", A: "9", NEW: "x" });
    expect(out).toBe("A=9\nWA_TOKEN=t\nB=2\nNEW=x\n");
    expect(setEnvLines("", { K: "v" })).toBe("K=v\n");
  });
});

describe("webhook signatures during the switch-over", () => {
  it("accepts the production app's and the Embedded Signup app's secret, nothing else", async () => {
    const h = await harness({ env: ES });
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    expect((await h.postRaw(body, sign(body, "app-secret"))).status).toBe(200);
    expect((await h.postRaw(body, sign(body, "es-secret"))).status).toBe(200);
    expect((await h.postRaw(body, sign(body, "other"))).status).toBe(401);
  });

  it("without ES_APP_SECRET only the production secret works", async () => {
    const h = await harness({ env: FORM });
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    expect((await h.postRaw(body, sign(body, "es-secret"))).status).toBe(401);
  });
});

describe("Embedded Signup", () => {
  it("is off (404, no card) until the app and config ids are set", async () => {
    const h = await harness({ env: FORM });
    expect((await h.app.request("/signup?t=x")).status).toBe(404);
    expect((await complete(h, {})).status).toBe(404);
    const cookie = await login(h);
    expect(await (await h.app.request("/admin/kitchen", { headers: { cookie } })).text()).not.toContain("Connect WhatsApp");
    expect((await postForm(h, "/admin/kitchen/signup", cookie)).status).toBe(303);
  });

  it("kitchen card gives a signed /signup link; the page loads Meta's SDK under its own CSP", async () => {
    const h = await harness({ env: ES });
    expect((await postForm(h, "/admin/kitchen/signup", "preppr_admin=bogus")).status).toBe(401);
    const cookie = await login(h);
    expect(await (await h.app.request("/admin/kitchen", { headers: { cookie } })).text()).toContain('action="/admin/kitchen/signup"');
    expect((await postForm(h, "/admin/kitchen/signup", cookie, "https://evil.example")).status).toBe(401);

    const res = await postForm(h, "/admin/kitchen/signup", cookie);
    expect(res.status).toBe(303);
    const loc = res.headers.get("location")!;
    expect(loc).toMatch(/^\/signup\?t=/);

    const pageRes = await h.app.request(loc);
    expect(pageRes.status).toBe(200);
    const csp = pageRes.headers.get("content-security-policy")!;
    const nonce = csp.match(/'nonce-([^']+)'/)![1]!;
    expect(csp).toContain("https://connect.facebook.net");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await pageRes.text();
    expect(html.match(new RegExp(`nonce="${nonce.replace(/[+/=]/g, "\\$&")}"`, "g"))).toHaveLength(2);
    expect(html).toContain('"configId":"222"');
    expect(html).toContain('"version":"v27.0"');
    expect(html).not.toContain("featureType");
    expect(html).not.toContain("sessionInfoVersion");

    expect((await h.app.request("/signup?t=forged")).status).toBe(401);
  });

  it("exchanges the code with the signup app's secret, subscribes the WABA, stores the token sealed", async () => {
    const h = await harness({ env: ES });
    await login(h); // opens the owner's 24 h window, so the "connected" notice can go out
    const calls = fakeGraph();
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const res = await complete(h, { t, code: "c0de", waba_id: "333", phone_number_id: "444" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, waba_id: "333", phone_number_id: "444", number: "Test Tiffin +1 201-555-0142" });

    const exchange = new URL(calls[0]!.url);
    expect(exchange.pathname).toBe("/v27.0/oauth/access_token");
    expect(exchange.searchParams.get("client_id")).toBe("111");
    expect(exchange.searchParams.get("client_secret")).toBe("es-secret");
    expect(calls[1]).toMatchObject({ method: "POST", auth: "Bearer biz-token-xyz" });
    expect(calls[1]!.url).toContain("/333/subscribed_apps");

    const [row] = await h.db.select().from(kv).where(eq(kv.key, "signup:444"));
    const rec = row!.value as SignupRecord;
    expect(JSON.stringify(rec)).not.toContain("biz-token-xyz");
    expect(readSignupToken("admin-secret", rec)).toBe("biz-token-xyz");
    expect(readSignupToken("other-secret", rec)).toBeNull();

    await h.drain();
    expect(h.wa.sent.at(-1)).toMatchObject({ to: OWNER, body: "WhatsApp connected: Test Tiffin +1 201-555-0142. Phone number ID 444, WABA 333." });
  });

  /** Runs the page's script with fake browser APIs; returns what it posted where. */
  async function pageScript(h: H) {
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const html = await (await h.app.request(`/signup?t=${t}`)).text();
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
    const run = async (opts: { finish?: Record<string, unknown> | null; code?: string | null; order?: "login-first" | "finish-first" }) => {
      const el = () => ({ textContent: "", className: "", style: {}, disabled: true, onclick: () => {} });
      const els: Record<string, ReturnType<typeof el>> = { status: el(), go: el() };
      const completes: Record<string, unknown>[] = [];
      const events: { stage: string; detail: Record<string, unknown> }[] = [];
      const handlers: Record<string, (ev: unknown) => void> = {};
      const timers: (() => void)[] = [];
      let extras: Record<string, unknown> | undefined;
      const window: Record<string, unknown> = { addEventListener: (n: string, f: (ev: unknown) => void) => (handlers[n] = f) };
      let loginCb: (r: unknown) => void = () => {};
      const FB = { init: () => {}, login: (cb: typeof loginCb, o: { extras?: Record<string, unknown> }) => ((extras = o.extras), (loginCb = cb)) };
      const fetchFake = async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (url === "/signup/event") events.push(body);
        else completes.push(body);
        return Response.json({ ok: true });
      };
      const setTimeoutFake = (f: () => void) => (timers.push(f), timers.length);
      new Function("window", "document", "FB", "fetch", "setTimeout", "clearTimeout", "navigator", script)(
        window,
        { getElementById: (id: string) => els[id] },
        FB,
        fetchFake,
        setTimeoutFake,
        () => {},
        { userAgent: "test" },
      );
      (window.fbAsyncInit as () => void)();
      els.go!.onclick();
      const login = () => loginCb(opts.code === null ? { status: "unknown" } : { status: "connected", authResponse: { code: opts.code ?? "c0de" } });
      const fin = () =>
        opts.finish !== null &&
        handlers.message!({ origin: "https://www.facebook.com", data: { type: "WA_EMBEDDED_SIGNUP", event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", data: opts.finish ?? {} } });
      if (opts.order === "finish-first") (fin(), login());
      else (login(), fin());
      await new Promise((r) => setImmediate(r));
      return { completes, events, timers, extras, status: () => els.status!.textContent };
    };
    return { t, run };
  }

  it("asks for v5 and understands its finish event (messaging_account_ids) and v4's (waba_id)", async () => {
    const h = await harness({ env: ES });
    const { t, run } = await pageScript(h);
    const v5 = await run({ finish: { phone_number_id: "444", is_on_biz_app: true, messaging_account_ids: ["333"] } });
    expect(v5.extras).toMatchObject({ version: "v5" });
    expect(v5.completes).toEqual([{ t, code: "c0de", attempt: expect.any(String), waba_id: "333", phone_number_id: "444" }]);
    expect((await run({ finish: { waba_id: "333" }, order: "finish-first" })).completes).toEqual([{ t, code: "c0de", attempt: expect.any(String), waba_id: "333" }]);
    const none = await run({ finish: {} });
    expect(none.completes).toEqual([]);
    expect(none.status()).toContain("without an account id");
  });

  it("reports each step (never the code), and posts the code alone when Meta's finish message never comes", async () => {
    const h = await harness({ env: ES });
    const { run } = await pageScript(h);
    const r = await run({ finish: null });
    expect(r.completes).toEqual([]);
    expect(r.events.map((e) => e.stage)).toEqual(["page_loaded", "sdk_loaded", "connect_clicked", "login_callback"]);
    expect(r.events[3]!.detail).toMatchObject({ status: "connected", has_code: true, has_ids: false });
    expect(JSON.stringify(r.events)).not.toContain("c0de");
    r.timers.forEach((f) => f()); // the 8 s wait (and the SDK timeout check, a no-op once loaded)
    await new Promise((res) => setImmediate(res));
    expect(r.completes).toEqual([expect.objectContaining({ code: "c0de" })]);
    expect(r.completes[0]).not.toHaveProperty("waba_id");
    expect(r.events.map((e) => e.stage)).toContain("waiting");

    const noCode = await run({ finish: { waba_id: "333" }, code: null, order: "finish-first" });
    expect(noCode.completes).toEqual([]);
    expect(noCode.status()).toContain("login returned no code");
    expect(noCode.status()).toMatch(/Ref [\w-]+/);
  });

  it("/signup/event stores the page's steps on the attempt, cleaned, behind the signed link", async () => {
    const h = await harness({ env: ES });
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const ev = (body: Record<string, unknown>) =>
      h.app.request("/signup/event", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await ev({ t: "forged", attempt: "abcdefgh12", stage: "sdk_loaded" })).status).toBe(401);
    expect((await ev({ t, attempt: "abcdefgh12", stage: "made_up" })).status).toBe(400);
    expect((await ev({ t, attempt: "abcdefgh12", stage: "login_callback", detail: { code: "secret", status: "connected", nested: { a: 1 }, long: "x".repeat(900) } })).status).toBe(200);
    const [a] = await recentAttempts(h.db);
    expect(a).toMatchObject({ attempt: "abcdefgh12", steps: [{ from: "page", stage: "login_callback", status: "connected", owner: OWNER }] });
    expect(a!.steps[0]).not.toHaveProperty("code");
    expect(a!.steps[0]).not.toHaveProperty("nested");
    expect(String(a!.steps[0]!.long)).toHaveLength(300);
  });

  it("looks up the number when Meta doesn't send it, and refuses to guess between several", async () => {
    const h = await harness({ env: ES });
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    let numbers: { id: string; is_on_biz_app?: boolean }[] = [{ id: "1" }, { id: "444", is_on_biz_app: true }];
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(url.includes("/phone_numbers") ? { data: numbers } : url.includes("/oauth/") ? { access_token: "tok" } : { success: true }),
    );
    const ok = await complete(h, { t, code: "c", waba_id: "333" });
    expect(await ok.json()).toMatchObject({ ok: true, phone_number_id: "444" });
    numbers = [{ id: "1" }, { id: "2" }];
    const res = await complete(h, { t, code: "c", waba_id: "333" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("2 on the account");
  });

  it("refuses expired links and bad input, and reports Graph errors without saving", async () => {
    const h = await harness({ env: ES });
    fakeGraph("subscribed_apps");
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    expect((await complete(h, { t: "forged", code: "c", waba_id: "1", phone_number_id: "2" })).status).toBe(401);
    expect((await complete(h, { t, code: "c", waba_id: "abc", phone_number_id: "2" })).status).toBe(400);
    const res = await complete(h, { t, code: "c", waba_id: "333", phone_number_id: "444" });
    expect(res.status).toBe(502);
    expect(await h.db.select().from(kv).where(eq(kv.key, "signup:444"))).toHaveLength(0);
  });
});

describe("Embedded Signup: tracing and alerts", () => {
  const OPS = { ...ES, OPERATOR_NUMBERS: "+12015550199" };

  it("without waba_id, reads the account from the token's scopes", async () => {
    const h = await harness({ env: ES });
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      if (url.includes("/oauth/")) return Response.json({ access_token: "tok" });
      if (url.includes("/debug_token"))
        return Response.json({ data: { granular_scopes: [{ scope: "whatsapp_business_management", target_ids: ["333"] }, { scope: "whatsapp_business_messaging", target_ids: ["333"] }] } });
      if (url.includes("/phone_numbers")) return Response.json({ data: [{ id: "444", is_on_biz_app: true }] });
      return Response.json({ success: true });
    });
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const res = await complete(h, { t, code: "c", attempt: "ref12345" });
    expect(await res.json()).toMatchObject({ ok: true, waba_id: "333", phone_number_id: "444" });
    const app = new URL(calls.find((u) => u.includes("/debug_token"))!).searchParams.get("access_token");
    expect(app).toBe("111|es-secret");
    const [a] = await recentAttempts(h.db);
    expect(a!.steps.map((s) => s.stage)).toEqual([
      "complete_received",
      "exchange_ok",
      "waba_from_token",
      "subscribe_ok",
      "saved",
      "sync_requested",
      "sync_requested",
    ]);
  });

  it("asks Meta for contacts + history right after saving; a refusal is traced, the signup still succeeds", async () => {
    const h = await harness({ env: ES });
    const sync: { url: string; body: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url.includes("/oauth/")) return Response.json({ access_token: "tok" });
      if (url.includes("/smb_app_data")) {
        sync.push({ url, body: String(init.body), auth: new Headers(init.headers).get("authorization") });
        if (String(init.body).includes("smb_app_state_sync"))
          return Response.json(
            { error: { code: 135000, message: "(#135000) Generic user error", error_data: { details: "Synchronization request can only be made within 24 hours of onboarding" } } },
            { status: 400 },
          );
      }
      return Response.json({ success: true });
    });
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const res = await complete(h, { t, code: "c", waba_id: "333", phone_number_id: "444", attempt: "ref67890" });
    expect(await res.json()).toMatchObject({ ok: true, phone_number_id: "444" });
    // Both are tried even though the first was refused, with the new business token.
    expect(sync.map((s) => JSON.parse(s.body).sync_type)).toEqual(["smb_app_state_sync", "history"]);
    expect(sync.every((s) => s.url.endsWith("/444/smb_app_data") && s.auth === "Bearer tok")).toBe(true);
    const [a] = await recentAttempts(h.db);
    const tail = a!.steps.slice(-2);
    expect(tail).toMatchObject([
      { stage: "sync_refused", type: "smb_app_state_sync", status: 400, detail: expect.stringContaining("24 hours") },
      { stage: "sync_requested", type: "history" },
    ]);
  });

  it("a Graph failure is traced with its step, code and fbtrace id, and operators are told", async () => {
    const h = await harness({ env: OPS });
    await h.say("+12015550199", "hi"); // operator's window open
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("/oauth/")
        ? Response.json({ error: { code: 100, error_subcode: 36007, message: "code expired", fbtrace_id: "AbC" } }, { status: 400 })
        : Response.json({}),
    );
    const t = signSignupToken("admin-secret", OWNER, new Date(h.clock.now));
    const res = await complete(h, { t, code: "c", waba_id: "333", attempt: "ref12345" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ step: "exchange", ref: "ref12345" });
    const [a] = await recentAttempts(h.db);
    expect(a!.steps.at(-1)).toMatchObject({ stage: "failed", step: "exchange", graphCode: 100, graphSubcode: 36007, fbtrace: "AbC" });
    expect(JSON.stringify(a)).not.toContain('"c"');
    await h.drain();
    expect(h.wa.sent.map((m) => m.body).join("\n")).toContain('Embedded Signup failed at "exchange" (ref ref12345');
  });

  const installed = (waba: string, event = "PARTNER_APP_INSTALLED") => ({
    event,
    waba_info: { waba_id: waba, partner_app_id: "111", owner_business_id: "999" },
  });

  it("Meta's account_update is recorded; the watchdog alerts when our side never finished", async () => {
    const h = await harness({ env: OPS });
    await h.say("+12015550199", "hi"); // operator's window open
    await h.postChange("account_update", installed("333", "PARTNER_ADDED"));
    await h.postChange("account_update", installed("333"));
    await h.postChange("account_update", installed("555"));
    const deps = { db: h.db, wa: h.wa, llm: h.llm, cfg: h.cfg, now: () => h.clock.now };
    expect(await runWatchdog(deps as never)).not.toContain("signup_incomplete");

    // 555 finishes on our side; 333 never does.
    await h.db.insert(kv).values({ key: "signup:777", value: { wabaId: "555", phoneNumberId: "777" } });
    h.advance(11 * 60 * 1000);
    const fired = await runWatchdog(deps as never);
    expect(fired.filter((f) => f === "signup_incomplete")).toHaveLength(1);
    await h.drain();
    const ops = h.wa.sent.map((m) => m.body).join("\n");
    expect(ops).toContain("WABA 333");
    expect(ops).not.toContain("WABA 555");
    expect(await runWatchdog(deps as never)).not.toContain("signup_incomplete"); // once per WABA
  });

  it("account trouble (removed, violation) goes to operators right away", async () => {
    const h = await harness({ env: OPS });
    await h.say("+12015550199", "hi"); // operator's window open
    await h.postChange("account_update", { event: "ACCOUNT_VIOLATION", waba_info: { waba_id: "333" }, violation_info: { violation_type: "SPAM" } });
    await h.drain();
    expect(h.wa.sent.map((m) => m.body).join("\n")).toContain("account_update ACCOUNT_VIOLATION for WABA 333");
  });
});

describe("public pages", () => {
  const env = { ...FORM, PRIVACY_EMAIL: "privacy@example.com", PRIVACY_OPERATOR: "Example Inc." };

  it("home page is public, script-free, names the operator and links privacy and deletion", async () => {
    const h = await harness({ env });
    const res = await h.app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("Example Inc.");
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/data-deletion"');
    expect(html).toContain("mailto:privacy@example.com");
    expect(html).not.toContain("<script");
  });

  it("/signup without a link explains where it comes from, whether signup is on or off", async () => {
    for (const e of [env, { ...env, ...ES }]) {
      const h = await harness({ env: e });
      const res = await h.app.request("/signup");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      const html = await res.text();
      expect(html).toContain("Connect WhatsApp");
      expect(html).not.toContain("<script");
      expect(html).not.toContain("connect.facebook.net");
    }
  });
});

describe("privacy page", () => {
  it("is public, script-free and names the contact email", async () => {
    const h = await harness({ env: { ...FORM, PRIVACY_EMAIL: "privacy@example.com", PRIVACY_OPERATOR: "Preppr" } });
    const res = await h.app.request("/privacy");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("mailto:privacy@example.com");
    expect(html).toContain('id="deletion"');
    expect(html).not.toContain("<script");
    const del = await h.app.request("/data-deletion");
    expect(del.status).toBe(302);
    expect(del.headers.get("location")).toBe("/privacy#deletion");
  });
});
