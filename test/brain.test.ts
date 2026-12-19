import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages, outbox } from "../src/core/db/schema";
import { runWatchdog } from "../src/core/jobs/watchdog";
import { conversationId, signBrain } from "../src/modules/brain/client";
import { BRAIN_BACKOFF_MS, expireLate, LATE_MS } from "../src/modules/brain/lane";
import { brainEvents } from "../src/modules/brain/schema";
import { harness, OWNER } from "./helpers";

const CUSTOMER = "+12015550123";
const BOSS = "+12015550144";
const API_KEY = "api-key-that-is-long-enough";
const env = { BRAIN_URL: "https://brain.test/hook", BRAIN_SECRET: "brain-secret", BRAIN_API_KEY: API_KEY, BRAIN_OWNER_NUMBERS: BOSS, BUSINESS_ID: "acme" };

type Call = { url: string; headers: Record<string, string>; body: any; raw: string; signal: AbortSignal };
let calls: Call[];
let answer: (c: Call) => Response | Promise<Response>;
const reply = (...texts: string[]) => Response.json({ replies: texts.map((text) => ({ text })) });

beforeEach(() => {
  calls = [];
  answer = () => reply("We deliver Monday to Saturday.");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const c = { url: String(url), headers: init.headers as Record<string, string>, raw: init.body as string, body: JSON.parse(init.body as string), signal: init.signal! };
    calls.push(c);
    return answer(c);
  });
});
afterEach(() => vi.unstubAllGlobals());

const only = (extra: Record<string, string> = {}) => harness({ env: { ...env, ...extra }, modules: ["brain"] });
type H = Awaited<ReturnType<typeof harness>>;
const api = (h: H, body: unknown, o: { key?: string; idem?: string | null } = {}) =>
  h.app.request("/v1/messages", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", authorization: `Bearer ${o.key ?? API_KEY}`, ...(o.idem === null ? {} : { "idempotency-key": o.idem ?? "k1" }) },
  });
const bodies = (out: { body: string }[]) => out.map((o) => o.body);
const deps = (h: H) => ({ db: h.db, wa: h.wa, cfg: h.cfg, now: () => h.clock.now }) as never;

describe("brain: asking", () => {
  it("sends a signed event and delivers the answer", async () => {
    const h = await only();
    expect(bodies(await h.say(CUSTOMER, "Do you deliver Sundays?", "wamid.q1"))).toEqual(["We deliver Monday to Saturday."]);
    const c = calls[0]!;
    expect(c.body).toEqual({
      id: "evt_wamid.q1",
      business: "acme",
      conversation: conversationId("acme", CUSTOMER),
      sender: { phone: CUSTOMER, name: null, role: "customer" },
      message: { type: "text", text: "Do you deliver Sundays?" },
    });
    expect(c.headers["x-preppr-signature"]).toBe(signBrain("brain-secret", c.headers["x-preppr-timestamp"]!, c.raw));
    expect(c.headers["x-preppr-timestamp"]).toBe(String(h.clock.now.getTime() / 1000));
    expect((await h.db.select().from(brainEvents))[0]).toMatchObject({ status: "done", attempts: 1 });
  });

  it("an empty list of replies is silence, not a failure", async () => {
    const h = await only();
    answer = () => reply();
    expect(await h.say(CUSTOMER, "ok thanks")).toEqual([]);
    h.advance(LATE_MS * 2);
    expect(await expireLate(deps(h))).toBe(0);
  });

  it("a redelivered message is asked and answered once", async () => {
    const h = await only();
    await h.say(CUSTOMER, "hi", "wamid.same");
    expect(await h.say(CUSTOMER, "hi", "wamid.same")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("retries a failure with the same id, then answers once", async () => {
    const h = await only();
    let n = 0;
    answer = () => (++n === 1 ? new Response("boom", { status: 502 }) : reply("Here you go"));
    expect(await h.say(CUSTOMER, "hi")).toEqual([]);
    h.advance(BRAIN_BACKOFF_MS[0]!);
    await h.drain();
    expect(bodies(h.wa.sent)).toEqual(["Here you go"]);
    expect(calls[0]!.body.id).toBe(calls[1]!.body.id);
  });

  it("gives up: apologises, tells the owner, invents nothing", async () => {
    const h = await only();
    await h.say(BOSS, "hi"); // opens the owner's window
    answer = () => new Response("", { status: 500 });
    await h.say(CUSTOMER, "Is it gluten free?");
    const n = h.wa.sent.length;
    for (const ms of BRAIN_BACKOFF_MS) {
      h.advance(ms);
      await h.drain();
    }
    expect(calls).toHaveLength(3);
    const out = h.wa.sent.slice(n);
    expect(out.map((o) => o.to)).toEqual([CUSTOMER, BOSS]);
    expect(out[0]!.body).toContain("can't answer that right now");
    expect(out[1]!.body).toContain("Is it gluten free?");
    expect((await h.db.select().from(brainEvents))[0]?.status).toBe("failed");
  });

  it("doesn't retry a refusal or an answer that breaks the contract", async () => {
    const h = await only();
    answer = () => new Response("", { status: 401 });
    expect(bodies(await h.say(CUSTOMER, "one"))[0]).toContain("can't answer");
    answer = () => Response.json({ text: "wrong shape" });
    expect(bodies(await h.say(CUSTOMER, "two"))[0]).toContain("can't answer");
    expect(calls).toHaveLength(2);
  });

  it("times out", async () => {
    const h = await only({ BRAIN_TIMEOUT_SEC: "1" });
    answer = (c) => new Promise((_, reject) => c.signal.addEventListener("abort", () => reject(c.signal.reason)));
    await h.say(CUSTOMER, "hello");
    expect((await h.db.select().from(brainEvents))[0]).toMatchObject({ status: "pending", lastError: "brain timed out after 1 s" });
  });

  it("speaks chat completions to a harness cell", async () => {
    const h = await only({ BRAIN_KIND: "openai", BRAIN_URL: "https://cell.test" });
    answer = () => Response.json({ choices: [{ message: { content: " Hello! " } }], usage: { prompt_tokens: 7, completion_tokens: 2 } });
    expect(bodies(await h.say(CUSTOMER, "hi"))).toEqual(["Hello!"]);
    expect(calls[0]).toMatchObject({ url: "https://cell.test/v1/chat/completions", headers: { authorization: "Bearer brain-secret" }, body: { user: conversationId("acme", CUSTOMER), messages: [{ role: "user", content: "hi" }] } });
    expect(calls[0]!.raw).not.toContain(CUSTOMER);
    expect((await h.db.select().from(brainEvents))[0]).toMatchObject({ promptTokens: 7, completionTokens: 2 });
  });

  it("a slow brain holds up neither other customers nor other modules", async () => {
    const STAFF = "+12015550155";
    const h = await harness({ env: { ...env, OPS_OWNER_NUMBERS: STAFF }, modules: ["ops", "brain"] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    answer = async (c) => {
      if (c.body.message.text === "slow") await gate;
      return reply(`re: ${c.body.message.text}`);
    };
    h.worker.start();
    try {
      await h.postRaw(h.payload(CUSTOMER, "slow"));
      h.worker.kick();
      await vi.waitFor(() => expect(calls).toHaveLength(1), 10_000);
      await h.postRaw(h.payload(STAFF, "TEAM"));
      await h.postRaw(h.payload("+12015550166", "quick"));
      h.worker.kick();
      await vi.waitFor(() => expect(h.wa.sent.map((m) => m.to).sort()).toEqual([STAFF, "+12015550166"].sort()), 10_000);
      release();
      await vi.waitFor(() => expect(h.wa.sent.at(-1)).toMatchObject({ to: CUSTOMER, body: "re: slow" }), 10_000);
    } finally {
      release();
      await h.worker.stop();
    }
  });

  it("shutdown cuts a call short and leaves the message queued", async () => {
    const h = await only();
    answer = (c) => new Promise((_, reject) => c.signal.addEventListener("abort", () => reject(c.signal.reason)));
    h.worker.start();
    await h.postRaw(h.payload(CUSTOMER, "hi"));
    h.worker.kick();
    await vi.waitFor(() => expect(calls).toHaveLength(1), 10_000);
    await h.worker.stop();
    expect((await h.db.select().from(brainEvents))[0]).toMatchObject({ status: "pending", attempts: 0 });
  });
});

describe("brain: who gets an answer", () => {
  it("the owner gets the switch, and is never sent to the customers' brain", async () => {
    const h = await only();
    expect(h.texts(await h.say(BOSS, "what were sales today?"))).toContain("ON and replying");
    await h.say(BOSS, "BOT OFF");
    expect(await h.say(CUSTOMER, "hi")).toEqual([]);
    expect(calls).toHaveLength(0);
    await h.say(BOSS, "bot on");
    expect(await h.say(CUSTOMER, "hi")).toHaveLength(1);
  });

  it("shadow asks the brain but sends nothing", async () => {
    const h = await only({ BOT_MODE: "shadow" });
    expect(await h.say(CUSTOMER, "hi")).toEqual([]);
    expect(calls).toHaveLength(1);
    expect((await h.db.select().from(outbox))[0]).toMatchObject({ status: "suppressed" });
  });

  it("STOP and START", async () => {
    const h = await only();
    await h.say(CUSTOMER, "stop");
    expect(await h.say(CUSTOMER, "hello?")).toEqual([]);
    expect((await api(h, { to: CUSTOMER, text: "offer" })).status).toBe(409);
    expect(calls).toHaveLength(0);
    await h.say(CUSTOMER, "Start");
    expect(await h.say(CUSTOMER, "hello?")).toHaveLength(1);
  });

  it("drops its answer when the owner replies while it is thinking", async () => {
    const h = await only();
    answer = async () => {
      const echo = { id: "wamid.echo.mid", from: "12015550199", to: CUSTOMER.slice(1), type: "text", text: { body: "Mine" } };
      await h.post({ object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field: "smb_message_echoes", value: { message_echoes: [echo] } }] }] });
      return reply("too late");
    };
    expect(await h.say(CUSTOMER, "hi")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("stays out of a chat the owner is handling in the Business app, for 4 hours", async () => {
    const h = await only();
    await h.echo(CUSTOMER, "I'll take this one");
    expect(await h.say(CUSTOMER, "thanks")).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(await (await api(h, { to: CUSTOMER, text: "x" })).json()).toEqual({ error: "person_in_chat" });
    h.advance(5 * 3600_000);
    expect(bodies(await h.say(CUSTOMER, "another thing"))).toEqual(["We deliver Monday to Saturday."]);
  });

  it("asks for text when sent a voice note", async () => {
    const h = await only();
    expect(h.texts(await h.say(CUSTOMER, { type: "audio" }))).toContain("only read text");
    expect(calls).toHaveLength(0);
  });

  it("stops at the daily cap and says so once", async () => {
    const h = await only({ BRAIN_DAILY_CAP: "1" });
    await h.say(BOSS, "hi");
    await h.say(CUSTOMER, "one");
    const second = await h.say(CUSTOMER, "two");
    expect(second.map((o) => o.to).sort()).toEqual([CUSTOMER, BOSS].sort());
    expect(await h.say(CUSTOMER, "three")).toEqual([]);
    expect(calls).toHaveLength(1);
    h.advance(24 * 3600_000);
    expect(bodies(await h.say(CUSTOMER, "four"))).toEqual(["We deliver Monday to Saturday."]);
  });
});

describe("brain: POST /v1/messages", () => {
  it("answers later, once per key", async () => {
    const h = await only();
    answer = () => new Response(null, { status: 202 });
    expect(await h.say(CUSTOMER, "check stock", "wamid.l1")).toEqual([]);
    const body = { event_id: "evt_wamid.l1", text: "Yes, 4 left" };
    const first = await api(h, body);
    expect([first.status, await first.json()]).toEqual([202, { status: "queued" }]);
    expect(await (await api(h, body)).json()).toEqual({ status: "duplicate" });
    await h.drain();
    expect(h.wa.sent.map((o) => [o.to, o.body])).toEqual([[CUSTOMER, "Yes, 4 left"]]);
    h.advance(LATE_MS * 2);
    expect(await expireLate(deps(h))).toBe(0);
  });

  it("a promised answer that never comes is a failure", async () => {
    const h = await only();
    answer = () => new Response(null, { status: 202 });
    await h.say(CUSTOMER, "hi");
    expect(await expireLate(deps(h))).toBe(0);
    h.advance(LATE_MS + 1000);
    expect(await expireLate(deps(h))).toBe(1);
    expect(await expireLate(deps(h))).toBe(0);
    await h.drain();
    expect(h.wa.sent.at(-1)!.body).toContain("can't answer that right now");
  });

  it("refuses bad keys, missing idempotency, wrong recipients and closed windows", async () => {
    const h = await only();
    await h.say(CUSTOMER, "hi", "wamid.r1");
    const n = h.wa.sent.length;
    expect((await api(h, { to: CUSTOMER, text: "x" }, { key: "wrong" })).status).toBe(401);
    expect((await api(h, { to: CUSTOMER, text: "x" }, { idem: null })).status).toBe(400);
    expect((await api(h, { text: "x" })).status).toBe(400);
    expect((await api(h, { event_id: "evt_nope", text: "x" })).status).toBe(404);
    expect((await api(h, { event_id: "evt_wamid.r1", to: BOSS, text: "x" })).status).toBe(400);
    const closed = await api(h, { to: "+12015550188", text: "x" });
    expect([closed.status, await closed.json()]).toEqual([409, { error: "window_closed" }]);
    await h.drain();
    expect(h.wa.sent).toHaveLength(n);
  });

  it("says when a message was recorded but not sent, and is off without a key", async () => {
    const h = await only({ BOT_MODE: "shadow" });
    await h.say(CUSTOMER, "hi");
    expect(await (await api(h, { to: CUSTOMER, text: "x" })).json()).toEqual({ status: "suppressed" });
    const off = await only({ BRAIN_API_KEY: "" });
    expect((await api(off, { to: CUSTOMER, text: "x" })).status).toBe(404);
  });
});

describe("brain next to the kitchen", () => {
  it("gets only what the kitchen can't answer; without a brain the owner does", async () => {
    const h = await harness({ env, modules: ["kitchen", "brain"] });
    await h.publishMenu();
    await h.onboard(CUSTOMER, "Asha");
    expect(h.texts(await h.say(CUSTOMER, "2 dal"))).toContain("$12.00");
    expect(calls).toHaveLength(0);
    expect(bodies(await h.say(CUSTOMER, "what's your refund policy"))).toEqual(["We deliver Monday to Saturday."]);
    expect(calls).toHaveLength(1);

    const plain = await harness();
    await plain.publishMenu();
    await plain.onboard(CUSTOMER, "Asha");
    const out = await plain.say(CUSTOMER, "what's your refund policy");
    expect(out.map((o) => o.to)).toContain(OWNER);
    expect(h.texts(out)).toContain("Needs you");
  });
});

describe("brain settings", () => {
  it("refuses half a setup, plain http and weak keys", async () => {
    await expect(only({ BRAIN_SECRET: "" })).rejects.toThrow(/both/);
    await expect(only({ BRAIN_URL: "http://brain.test" })).rejects.toThrow(/https/);
    await expect(only({ BRAIN_API_KEY: "short" })).rejects.toThrow(/24/);
  });

  it("keeps message text out of error logs", async () => {
    const h = await only();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    answer = () => new Response("echo: my secret question", { status: 400 });
    await h.say(CUSTOMER, "my secret question");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("secret question");
    spy.mockRestore();
    expect(await h.db.select().from(messages)).not.toHaveLength(0);
    await runWatchdog(deps(h));
  });
});
