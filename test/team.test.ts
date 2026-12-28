import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "../src/core/db/schema";
import { toGraphPayload } from "../src/core/wa/client";
import { loadConfig } from "../src/modules";
import { signTeam } from "../src/modules/team/brain";
import { mentionText, parseCommand } from "../src/modules/team/chat";
import { TEAM_BACKOFF_MS } from "../src/modules/team/lane";
import { teamEvents, teamGroups } from "../src/modules/team/schema";
import { harness, OWNER, testEnv } from "./helpers";

const BOSS = "+12015550144"; // ops owner
const RAVI = "+12015550155"; // TEAM_NUMBERS
const STRANGER = "+12015550123"; // a customer
const GROUP = "120363025555555555";
const env = { TEAM_BRAIN_URL: "https://brain.test/team", TEAM_BRAIN_SECRET: "team-secret", TEAM_NUMBERS: RAVI, BUSINESS_ID: "acme", OPS_OWNER_NUMBERS: BOSS };

type Call = { url: string; method: string; headers: Record<string, string>; body: any; raw: string };
let brainCalls: Call[];
let graphCalls: Call[];
let answer: (c: Call) => Response | Promise<Response>;
const reply = (...texts: string[]) => Response.json({ replies: texts.map((text) => ({ text })) });

beforeEach(() => {
  brainCalls = [];
  graphCalls = [];
  answer = () => new Response(null, { status: 202 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const raw = (init.body as string) ?? "";
    const c = { url: String(url), method: init.method ?? "GET", headers: init.headers as Record<string, string>, raw, body: raw ? JSON.parse(raw) : null };
    if (c.url.startsWith("https://graph.facebook.com/")) {
      graphCalls.push(c);
      return Response.json(c.url.endsWith("/invite_link") ? { messaging_product: "whatsapp", invite_link: "https://chat.whatsapp.com/NEW" } : { messaging_product: "whatsapp" });
    }
    brainCalls.push(c);
    return answer(c);
  });
});
afterEach(() => vi.unstubAllGlobals());

const make = (extra: Record<string, string> = {}, modules = ["team", "ops"]) => harness({ env: { ...env, ...extra }, modules });
type H = Awaited<ReturnType<typeof make>>;
const bodies = (out: { body: string }[]) => out.map((o) => o.body);

let seq = 0;
/** A participant's message in a group, as Meta sends it. */
async function sayInGroup(h: H, from: string | null, text: string, o: { userId?: string; name?: string } = {}) {
  const before = h.wa.sent.length;
  const id = `wamid.g${++seq}`;
  const message: Record<string, unknown> = { id, group_id: GROUP, timestamp: String(Math.floor(h.clock.now.getTime() / 1000)), type: "text", text: { body: text } };
  if (from) message.from = from.replace("+", "");
  if (o.userId) message.from_user_id = o.userId;
  const contact = { profile: { name: o.name ?? "Sam" }, ...(from ? { wa_id: from.replace("+", "") } : {}), ...(o.userId ? { user_id: o.userId } : {}) };
  const res = await h.post({ object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", contacts: [contact], messages: [message] } }] }] });
  if (res.status !== 200) throw new Error(`webhook ${res.status}`);
  await h.drain();
  return h.wa.sent.slice(before);
}
const groupCreated = (h: H, subject = "Kitchen team") =>
  h.postChange("group_lifecycle_update", { groups: [{ type: "group_create", group_id: GROUP, subject, invite_link: "https://chat.whatsapp.com/ABC", join_approval_mode: "auto_approve", request_id: "r1", timestamp: "1" }] });

describe("team: one-to-one", () => {
  it("keeps a teammate's ordinary message: signed, no reply", async () => {
    const h = await make();
    expect(await h.say(RAVI, "walk-in fridge is making a noise again", "wamid.t1")).toEqual([]);
    expect(brainCalls).toHaveLength(1);
    const c = brainCalls[0]!;
    expect(c.body).toEqual({
      id: "team_wamid.t1",
      business: "acme",
      kind: "message",
      command: null,
      chat: { type: "direct", id: RAVI },
      sender: { phone: RAVI, userId: null, name: null, role: "staff" },
      message: { id: "wamid.t1", type: "text", text: "walk-in fridge is making a noise again" },
      at: h.clock.now.toISOString(),
    });
    expect(c.headers["x-preppr-signature"]).toBe(signTeam("team-secret", c.headers["x-preppr-timestamp"]!, c.raw));
    expect((await h.db.select().from(teamEvents))[0]).toMatchObject({ status: "done", replies: 0 });
  });

  it("never sends a customer's message to the brain", async () => {
    const h = await make();
    await h.say(STRANGER, "do you deliver?");
    expect(brainCalls).toEqual([]);
    expect(await h.db.select().from(teamEvents)).toEqual([]);
  });

  it("/remember goes to the brain as a command, and its answer comes back", async () => {
    const h = await make();
    answer = () => reply("Saved: the walk-in is serviced on the 1st.");
    expect(bodies(await h.say(RAVI, "/remember the walk-in is serviced on the 1st"))).toEqual(["Saved: the walk-in is serviced on the 1st."]);
    expect(brainCalls).toHaveLength(1);
    expect(brainCalls[0]!.body).toMatchObject({ kind: "command", command: "remember", message: { text: "the walk-in is serviced on the 1st" } });
  });

  it("/help is answered here, without the brain", async () => {
    const h = await make();
    expect(bodies(await h.say(RAVI, "/help"))[0]).toContain("/remember");
    expect(brainCalls).toEqual([]);
  });

  it("the owner's shift commands still work, and are kept too", async () => {
    const h = await make();
    const out = await h.say(BOSS, "TEAM");
    expect(out.length).toBeGreaterThan(0);
    expect(brainCalls.map((c) => c.body.message.text)).toEqual(["TEAM"]);
    expect(brainCalls[0]!.body.sender.role).toBe("owner");
  });

  it("TEAM_LOG=commands keeps only commands", async () => {
    const h = await make({ TEAM_LOG: "commands" });
    await h.say(RAVI, "just chatting");
    await h.say(RAVI, "/ask when is the fridge serviced?");
    expect(brainCalls.map((c) => c.body.kind)).toEqual(["command"]);
  });

  it("retries a failure with the same id", async () => {
    const h = await make();
    let n = 0;
    answer = () => (++n === 1 ? new Response("", { status: 503 }) : reply("Here"));
    expect(await h.say(RAVI, "/summary")).toEqual([]);
    h.advance(TEAM_BACKOFF_MS[0]!);
    await h.drain();
    expect(bodies(h.wa.sent)).toEqual(["Here"]);
    expect(brainCalls[0]!.body.id).toBe(brainCalls[1]!.body.id);
  });

  it("gives up: a command is told it wasn't saved; a plain message is silent", async () => {
    const h = await make();
    answer = () => new Response("", { status: 500 });
    await h.say(RAVI, "plain note");
    await h.say(RAVI, "/decision no lunch special in January");
    // One chat is delivered in order: the command waits until the note has given up.
    for (const ms of [...TEAM_BACKOFF_MS, ...TEAM_BACKOFF_MS]) {
      h.advance(ms);
      await h.drain();
    }
    expect(bodies(h.wa.sent)).toEqual(["Sorry, the team brain isn't reachable right now. That wasn't saved. Please try again in a few minutes."]);
    expect((await h.db.select().from(teamEvents)).map((r) => r.status)).toEqual(["failed", "failed"]);
  });

  it("doesn't retry an answer that breaks the contract", async () => {
    const h = await make();
    answer = () => Response.json({ text: "wrong shape" });
    await h.say(RAVI, "/ask anything?");
    expect(brainCalls).toHaveLength(1);
    expect(bodies(h.wa.sent)[0]).toContain("can't answer that");
  });
});

describe("team: groups", () => {
  it("group messages never reach one-to-one flows when no module handles groups", async () => {
    const h = await harness();
    expect(await sayInGroup(h, OWNER, "MENU Mon: Dal 6")).toEqual([]);
    const [row] = await h.db.select().from(messages);
    expect(row).toMatchObject({ phone: `group:${GROUP}`, intent: "group_unhandled" });
  });

  it("with TEAM_GROUPS off, group messages are ignored", async () => {
    const h = await make();
    await sayInGroup(h, RAVI, "hello group");
    expect(brainCalls).toEqual([]);
  });

  it("a new group: owner gets the link; messages are kept; @vybd is answered in the group", async () => {
    const h = await make({ TEAM_GROUPS: "1" });
    await h.say(BOSS, "hi"); // opens the owner's window
    brainCalls = [];
    expect(bodies(await groupCreated(h))[0]).toContain("https://chat.whatsapp.com/ABC");

    await sayInGroup(h, RAVI, "delivery came in short 2 cases", { name: "Ravi" });
    expect(brainCalls[0]!.body).toMatchObject({ kind: "message", chat: { type: "group", id: GROUP }, sender: { phone: RAVI, name: "Ravi", role: "staff" } });

    answer = (c) => (c.body.kind === "command" ? reply("You agreed net 30 with FreshCo.") : new Response(null, { status: 202 }));
    const out = await sayInGroup(h, BOSS, "@vybd what did we agree about supplier payments?");
    expect(out.map((o) => [o.to, o.body])).toEqual([[`group:${GROUP}`, "You agreed net 30 with FreshCo."]]);
    expect(brainCalls.at(-1)!.body).toMatchObject({ kind: "command", command: "ask", message: { text: "what did we agree about supplier payments?" } });
    expect(toGraphPayload(out[0]!)).toMatchObject({ recipient_type: "group", to: GROUP, type: "text" });
  });

  it("someone with a hidden number, not on the team, is a guest", async () => {
    const h = await make({ TEAM_GROUPS: "1" });
    await groupCreated(h);
    await sayInGroup(h, null, "hi all", { userId: "US.1234", name: "Kim" });
    expect(brainCalls.at(-1)!.body.sender).toEqual({ phone: null, userId: "US.1234", name: "Kim", role: "guest" });
  });

  it("a deleted or suspended group is ignored", async () => {
    const h = await make({ TEAM_GROUPS: "1" });
    await groupCreated(h);
    await h.postChange("group_status_update", { groups: [{ type: "group_suspend", group_id: GROUP }] });
    await sayInGroup(h, RAVI, "anyone?");
    expect(brainCalls).toEqual([]);
    expect((await h.db.select().from(teamGroups))[0]!.status).toBe("suspended");
  });

  it("owner commands: create, link, reset", async () => {
    const h = await make({ TEAM_GROUPS: "1" });
    expect(bodies(await h.say(BOSS, "GROUP CREATE Kitchen team"))[0]).toContain("Making the group");
    expect(graphCalls[0]).toMatchObject({ method: "POST", body: { messaging_product: "whatsapp", subject: "Kitchen team", join_approval_mode: "auto_approve" } });
    expect(graphCalls[0]!.url).toMatch(/\/groups$/);
    await groupCreated(h);
    expect(bodies(await h.say(BOSS, "GROUP LINK"))[0]).toContain("https://chat.whatsapp.com/ABC");
    expect(bodies(await h.say(BOSS, "GROUP RESET"))[0]).toContain("https://chat.whatsapp.com/NEW");
    expect(graphCalls.at(-1)).toMatchObject({ method: "POST" });
    expect(graphCalls.at(-1)!.url).toMatch(new RegExp(`/${GROUP}/invite_link$`));
    // Group commands are the owner's business, not the brain's.
    expect(brainCalls.filter((c) => /^GROUP/i.test(c.body.message.text))).toEqual([]);
  });

  it("only owners run group commands", async () => {
    const h = await make({ TEAM_GROUPS: "1" });
    await h.say(RAVI, "GROUP CREATE mine");
    expect(graphCalls).toEqual([]);
  });

  it("buttons can't go to a group", () => {
    expect(() => toGraphPayload({ kind: "buttons", to: `group:${GROUP}`, body: "x", buttons: [{ id: "a", title: "A" }] })).toThrow(/group/);
  });
});

describe("team: settings and parsing", () => {
  const base = { ...testEnv, ...env, MODULES: "team" } as unknown as NodeJS.ProcessEnv;
  it("refuses groups on a coexistence number", () => {
    expect(() => loadConfig({ ...base, TEAM_GROUPS: "1", WA_COEXISTENCE: "1" })).toThrow(/Business app/);
  });
  it("needs both URL and secret, https", () => {
    expect(() => loadConfig({ ...base, TEAM_BRAIN_SECRET: "" })).toThrow(/both/);
    expect(() => loadConfig({ ...base, TEAM_BRAIN_URL: "http://brain.example" })).toThrow(/https/);
  });
  it("reads commands strictly", () => {
    expect(parseCommand("/remember  oven at 450")).toEqual({ command: "remember", text: "oven at 450" });
    expect(parseCommand("/Summary")).toEqual({ command: "summary", text: "" });
    expect(parseCommand("/remember")).toBeNull();
    expect(parseCommand("/weather")).toBeNull();
    expect(parseCommand("remember this")).toBeNull();
  });
  it("finds @mentions by name or number", () => {
    const ctx = { cfg: { botNumber: "12015550199", team: { botName: "vybd" } } } as never;
    expect(mentionText(ctx, "@vybd who is on Friday?")).toBe("who is on Friday?");
    expect(mentionText(ctx, "hey @12015550199, prices?")).toBe("hey prices?");
    expect(mentionText(ctx, "email me@vybd.ai")).toBeNull();
  });
});

describe("team: signup number", () => {
  const signupEnv = { TEAM_SIGNUP: "1", TEAM_NUMBERS: "" };
  const OWNER2 = "+12015550166";
  const make2 = (extra: Record<string, string> = {}) => make({ ...signupEnv, ...extra }, ["team"]);
  const codeIn = (body: string) => body.match(/JOIN%20([A-Z0-9]{6})/)?.[1] ?? null;

  /** Owner signs up "Acme Bakery"; returns the invite code. */
  async function signUp(h: H, phone = BOSS, name = "Acme Bakery") {
    expect(bodies(await h.say(phone, "hi"))[0]).toContain("what's it called?");
    const confirm = await h.say(phone, name);
    expect(confirm[0]).toMatchObject({ kind: "buttons", body: `Set up *${name}*, with you as the owner?` });
    const done = await h.say(phone, { replyId: "team_signup_yes", title: "Create it" });
    expect(done[0]!.body).toContain(`*${name}* is set up`);
    return codeIn(done[0]!.body)!;
  }

  it("a stranger sets up a business and gets an invite link", async () => {
    const h = await make2();
    const code = await signUp(h);
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    expect(brainCalls.map((c) => [c.body.kind, c.body.message.text, c.body.sender.role])).toEqual([["business_created", "Acme Bakery", "owner"]]);
    expect(brainCalls[0]!.body.business).toMatch(/^biz_/);
  });

  it("a teammate joins with the link; their messages go to that business", async () => {
    const h = await make2();
    const code = await signUp(h);
    const biz = brainCalls[0]!.body.business;
    const out = await h.say(RAVI, `JOIN ${code}`);
    expect(out.map((o) => o.to)).toEqual([RAVI, BOSS]);
    expect(out[0]!.body).toContain("Welcome to *Acme Bakery*");
    expect(out[1]!.body).toContain("joined *Acme Bakery*");
    expect(await h.say(RAVI, "flour delivery is late again")).toEqual([]);
    expect(brainCalls.slice(1).map((c) => [c.body.kind, c.body.business, c.body.sender.role])).toEqual([
      ["member_joined", biz, "staff"],
      ["message", biz, "staff"],
    ]);
  });

  it("a bad or replaced code doesn't work", async () => {
    const h = await make2();
    const old = await signUp(h);
    expect(bodies(await h.say(RAVI, "JOIN ZZZZZZ"))[0]).toContain("doesn't work");
    const fresh = codeIn(bodies(await h.say(BOSS, "/invite new"))[0]!)!;
    expect(fresh).not.toBe(old);
    expect(bodies(await h.say(RAVI, `JOIN ${old}`))[0]).toContain("doesn't work");
    expect(bodies(await h.say(RAVI, `JOIN ${fresh}`))[0]).toContain("Welcome");
  });

  it("only owners invite and remove; a removed person is a stranger again", async () => {
    const h = await make2();
    const code = await signUp(h);
    await h.say(RAVI, `JOIN ${code}`);
    expect(bodies(await h.say(RAVI, "/invite"))[0]).toContain("Only an owner");
    expect(bodies(await h.say(BOSS, "/team"))[0]).toContain("2 people");
    expect(bodies(await h.say(BOSS, `/remove ${RAVI.slice(-4)}`))[0]).toContain("is off *Acme Bakery*");
    brainCalls = [];
    expect(bodies(await h.say(RAVI, "still here?"))[0]).toContain("what's it called?");
    expect(brainCalls).toEqual([]);
  });

  it("someone on two teams picks one with /switch", async () => {
    const h = await make2();
    const acme = await signUp(h);
    await signUp(h, OWNER2, "Bolt Cafe");
    await h.say(RAVI, `JOIN ${acme}`);
    const bolt = codeIn(bodies(await h.say(OWNER2, "/invite"))[0]!)!;
    await h.say(RAVI, `JOIN ${bolt}`);
    const list = bodies(await h.say(RAVI, "/switch"))[0]!;
    expect(list).toContain("1. Bolt Cafe ← now");
    await h.say(RAVI, "/switch 2");
    brainCalls = [];
    await h.say(RAVI, "note for acme");
    const acmeId = (await h.db.select().from(teamEvents)).find((r) => r.kind === "business_created" && r.text === "Acme Bakery")!.business;
    expect(brainCalls[0]!.body.business).toBe(acmeId);
  });

  it("cancel stops a signup; ordinary chat from a member gets no reply", async () => {
    const h = await make2();
    await h.say(RAVI, "hello");
    expect(bodies(await h.say(RAVI, "cancel"))[0]).toContain("stopped");
    await signUp(h);
    expect(await h.say(BOSS, "ok thanks")).toEqual([]);
  });

  it("caps new businesses per day", async () => {
    const h = await make2({ TEAM_SIGNUP_DAILY_CAP: "1" });
    await signUp(h);
    await h.say(OWNER2, "hi");
    await h.say(OWNER2, "Bolt Cafe");
    expect(bodies(await h.say(OWNER2, { replyId: "team_signup_yes" }))[0]).toContain("today's limit");
  });

  it("a signup number can't also take kitchen customers", () => {
    const e = { ...testEnv, ...env, ...signupEnv, MODULES: "team,kitchen" } as unknown as NodeJS.ProcessEnv;
    expect(() => loadConfig(e)).toThrow(/Only one module can take messages from unknown numbers/);
  });
});
