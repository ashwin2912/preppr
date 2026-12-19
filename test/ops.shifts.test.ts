import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { kvGet, kvSet } from "../src/core/db/kv";
import { outbox } from "../src/core/db/schema";
import type { Outbound } from "../src/core/wa/types";
import { opsDeps } from "../src/modules/ops/ctx";
import { runReminders } from "../src/modules/ops/jobs/reminders";
import { opsEvents, shifts, teamMembers } from "../src/modules/ops/schema";
import { harness, OWNER, testEnv } from "./helpers";

const BOSS = "+12015550110";
const RAVI = "+12015550111";
const PRIYA = "+12015550112";
const MEENA = "+12015550113";
const STRANGER = "+12015550177";
const HOUR = 60 * 60 * 1000;

const cafe = (env: Record<string, string> = {}) => harness({ env: { OPS_OWNER_NUMBERS: BOSS, KITCHEN_NAME: "Masala Cafe", ...env }, modules: ["ops"] });
type H = Awaited<ReturnType<typeof cafe>>;

const to = (out: Outbound[], phone: string) => out.filter((o) => o.to === phone);
const button = (out: Outbound[], prefix: string) => {
  const b = out.flatMap((o) => (o.kind === "buttons" ? o.buttons : [])).find((x) => x.id.startsWith(prefix));
  if (!b) throw new Error(`no ${prefix} button in ${JSON.stringify(out)}`);
  return { replyId: b.id };
};
/** Owner writes shifts and taps Send. */
async function roster(h: H, text: string, by = BOSS) {
  return h.say(by, button(await h.say(by, text), "ops_send:"));
}
async function staffed(env?: Record<string, string>) {
  const h = await cafe(env);
  for (const [p, n] of [[RAVI, "Ravi"], [PRIYA, "Priya"]] as const) {
    await h.say(BOSS, `TEAM ADD ${p} ${n}`);
    await h.say(p, "JOIN");
  }
  return h;
}
const remind = async (h: H) => {
  const before = h.wa.sent.length;
  await runReminders(opsDeps({ db: h.db, wa: h.wa, cfg: h.cfg, now: () => h.clock.now }));
  await h.drain();
  return h.wa.sent.slice(before);
};
const all = (h: H) => h.db.select().from(shifts).orderBy(asc(shifts.id));

describe("team", () => {
  it("boots with only OPS_OWNER_NUMBERS, ignores strangers", async () => {
    const h = await cafe();
    expect(h.cfg.modules.map((m) => m.name)).toEqual(["ops"]);
    expect(h.worker.periodicNames()).toEqual(["watchdog", "shift_reminders"]);
    expect((await h.app.request("/admin/kitchen")).status).toBe(404);
    expect(await h.say(STRANGER, "JOIN")).toEqual([]);
  });

  it("adds someone without a redeploy, and sends them nothing until they write first", async () => {
    const h = await cafe();
    const out = await h.say(BOSS, `TEAM ADD ${RAVI} Ravi`);
    expect(to(out, RAVI)).toEqual([]);
    expect(h.texts(out)).toContain("https://wa.me/12015550199?text=JOIN");
    const pub = await roster(h, "Ravi Fri 5-11");
    expect(to(pub, RAVI)).toEqual([]);
    expect(h.texts(pub)).toContain("haven't joined yet");
    // The waiting offer follows the first message.
    const joined = await h.say(RAVI, "hi");
    expect(joined).toHaveLength(2);
    expect(h.texts(joined)).toContain("Fri, Oct 23, 5 PM – 11 PM");
    expect(button(joined, "ops_yes:")).toBeTruthy();
  });

  it("adds people from shared contacts", async () => {
    const h = await cafe();
    const p = h.payload(BOSS, "x") as any;
    const m = p.entry[0].changes[0].value.messages[0];
    delete m.text;
    Object.assign(m, { type: "contacts", contacts: [{ name: { formatted_name: "Meena Rao" }, phones: [{ phone: "(201) 555-0113", wa_id: "12015550113" }] }] });
    await h.post(p);
    await h.drain();
    expect((await h.db.select().from(teamMembers)).map((x) => [x.name, x.phone, x.role])).toEqual([["Meena Rao", MEENA, "staff"]]);
  });

  it("only the owner can make, change or remove managers; staff can't touch the team", async () => {
    const h = await staffed();
    await h.say(BOSS, `TEAM ADD ${PRIYA} Priya manager`);
    expect(h.texts(await h.say(PRIYA, `TEAM ADD ${MEENA} Meena manager`))).toContain("only the owner");
    expect(h.texts(await h.say(PRIYA, `TEAM ADD ${PRIYA} Priya staff`))).toContain("only the owner");
    expect(h.texts(await h.say(PRIYA, `TEAM ADD ${MEENA} Meena`))).toContain("Added Meena (staff)");
    expect(h.texts(await h.say(RAVI, `TEAM ADD ${STRANGER} Friend`))).toContain("Only managers");
    expect(h.texts(await h.say(RAVI, "Priya Fri 5-11"))).toContain("didn't get that");
    expect(await all(h)).toEqual([]);
  });

  it("refuses a second person with the same name", async () => {
    const h = await staffed();
    expect(h.texts(await h.say(BOSS, `TEAM ADD ${MEENA} ravi`))).toContain("already a Ravi");
  });

  it("removing someone frees their shifts and cuts their access", async () => {
    const h = await staffed();
    await roster(h, "Ravi Fri 5-11");
    expect(h.texts(await h.say(BOSS, "TEAM REMOVE Ravi"))).toContain("SHIFT COVER 1");
    expect((await all(h))[0]!.status).toBe("declined");
    expect(await h.say(RAVI, "SHIFTS")).toEqual([]);
  });

  it("STOP silences shift messages until START", async () => {
    const h = await staffed();
    await h.say(RAVI, "STOP");
    const pub = await roster(h, "Ravi Fri 5-11");
    expect(to(pub, RAVI)).toEqual([]);
    expect(h.texts(pub)).toContain("turned messages off");
    expect(h.texts(await h.say(RAVI, "START"))).toContain("Can you work it?");
  });
});

describe("shifts", () => {
  it("sends nothing before the tap, then offers; accept shows in SHIFTS", async () => {
    const h = await staffed();
    const preview = await h.say(BOSS, "Ravi Fri 5-11\nPriya Sat 9-5");
    expect(preview.map((o) => o.to)).toEqual([BOSS]);
    expect(await all(h)).toEqual([]);
    const out = await h.say(BOSS, button(preview, "ops_send:"));
    expect(to(out, RAVI)).toHaveLength(1);
    expect(to(out, PRIYA)).toHaveLength(1);
    expect(h.texts(await h.say(RAVI, button(to(out, RAVI), "ops_yes:")))).toContain("You're on: Fri, Oct 23, 5 PM – 11 PM");
    const list = h.texts(await h.say(BOSS, "SHIFTS"));
    expect(list).toContain("#1 5 PM – 11 PM Ravi ✅");
    expect(list).toContain("#2 9 AM – 5 PM Priya ⏳");
    const mine = h.texts(await h.say(RAVI, "shifts"));
    expect(mine).toContain("#1");
    expect(mine).not.toContain("#2");
  });

  it("a second tap on Send, or Discard after it, changes nothing", async () => {
    const h = await staffed();
    const preview = await h.say(BOSS, "Ravi Fri 5-11");
    await h.say(BOSS, button(preview, "ops_send:"));
    const again = await h.say(BOSS, button(preview, "ops_send:"));
    expect(again.map((o) => o.to)).toEqual([BOSS]);
    expect(h.texts(again)).toContain("Already sent");
    expect(h.texts(await h.say(BOSS, button(preview, "ops_drop:")))).toContain("already sent");
    expect(await all(h)).toHaveLength(1);
  });

  it("a confirm that crashed before finishing can run again without duplicates", async () => {
    const h = await staffed();
    const preview = await h.say(BOSS, "Ravi Fri 5-11");
    const send = button(preview, "ops_send:");
    await h.say(BOSS, send);
    // As if the process died just before the draft was marked sent.
    const key = `ops_draft:${send.replyId.slice("ops_send:".length)}`;
    const draft = (await kvGet<{ sent: boolean }>(h.db, key))!;
    expect(draft.sent).toBe(true);
    await kvSet(h.db, key, { ...draft, sent: false }, h.clock.now);
    expect(to(await h.say(BOSS, send), RAVI)).toEqual([]);
    expect(await all(h)).toHaveLength(1);
  });

  it("discard stops the draft for good", async () => {
    const h = await staffed();
    const preview = await h.say(BOSS, "Ravi Fri 5-11");
    await h.say(BOSS, button(preview, "ops_drop:"));
    expect(h.texts(await h.say(BOSS, button(preview, "ops_send:")))).toContain("discarded");
    expect(await all(h)).toEqual([]);
  });

  it("one bad line stops the whole message", async () => {
    const h = await staffed();
    const out = await h.say(BOSS, "Ravi Fri 5-11\nZed Sat 9-5\nRavi Fri 8pm-10pm");
    expect(h.texts(out)).toContain("no one called Zed");
    expect(h.texts(out)).toContain("overlaps another line for Ravi");
    expect(h.buttonsOf(out)).toEqual([]);
  });

  it("refuses to double-book", async () => {
    const h = await staffed();
    await roster(h, "Ravi Fri 5-11");
    expect(h.texts(await h.say(BOSS, "Ravi Fri 10pm-2am"))).toContain("Ravi already has #1");
  });

  it("a demoted manager's old Send button no longer works", async () => {
    const h = await staffed();
    await h.say(BOSS, `TEAM ADD ${PRIYA} Priya manager`);
    const preview = await h.say(PRIYA, "Ravi Fri 5-11");
    await h.say(BOSS, `TEAM ADD ${PRIYA} Priya staff`);
    await h.say(PRIYA, button(preview, "ops_send:"));
    expect(await all(h)).toEqual([]);
  });

  it("can't work → manager offers it → first tap wins", async () => {
    const h = await staffed();
    await h.say(BOSS, `TEAM ADD ${MEENA} Meena`);
    await h.say(MEENA, "JOIN");
    const out = await roster(h, "Ravi Fri 5-11");
    const no = await h.say(RAVI, button(to(out, RAVI), "ops_no:"));
    expect(h.texts(to(no, BOSS))).toContain("Ravi can't work Fri, Oct 23, 5 PM – 11 PM");
    const offer = await h.say(BOSS, button(to(no, BOSS), "ops_cover:"));
    expect(to(offer, RAVI)).toEqual([]);
    const take = button(to(offer, PRIYA), "ops_take:");
    const won = await h.say(PRIYA, take);
    expect(h.texts(to(won, PRIYA))).toContain("It's yours");
    expect(h.texts(to(won, BOSS))).toContain("Priya is covering");
    expect(h.texts(await h.say(MEENA, take))).toContain("already covered");
    // Ravi's old buttons don't touch Priya's shift.
    await h.say(RAVI, button(to(out, RAVI), "ops_yes:"));
    await h.say(RAVI, button(to(out, RAVI), "ops_no:"));
    const [s] = await all(h);
    const [priya] = await h.db.select().from(teamMembers).where(eq(teamMembers.phone, PRIYA));
    expect(s).toMatchObject({ status: "accepted", memberId: priya!.id });
    expect((await h.db.select({ a: opsEvents.action }).from(opsEvents).where(eq(opsEvents.subject, "shift:1")).orderBy(asc(opsEvents.id))).map((e) => e.a)).toEqual([
      "shift.created",
      "shift.declined",
      "shift.cover_asked",
      "shift.taken",
    ]);
  });

  it("staff can give up a shift by number, only their own", async () => {
    const h = await staffed();
    await roster(h, "Ravi Fri 5-11");
    expect(h.texts(await h.say(PRIYA, "can't 1"))).toContain("isn't yours");
    expect(h.texts(to(await h.say(RAVI, "can’t work 1"), BOSS))).toContain("Ravi can't work");
  });

  it("cancel tells the person", async () => {
    const h = await staffed();
    await roster(h, "Ravi Fri 5-11");
    const out = await h.say(BOSS, "SHIFT CANCEL 1");
    expect(h.texts(to(out, RAVI))).toContain("is cancelled");
    expect(h.texts(await h.say(BOSS, "SHIFT CANCEL banana"))).toContain("Which shift?");
  });
});

describe("closed 24 h window", () => {
  it("without templates the manager is told, and the offer follows the person's next message", async () => {
    const h = await staffed();
    h.advance(30 * HOUR);
    const pub = await roster(h, "Ravi Fri 5-11");
    expect(to(pub, RAVI)).toEqual([]);
    expect(h.texts(pub)).toContain("won't let me message Ravi");
    expect(h.texts(await h.say(RAVI, "SHIFTS"))).toContain("Can you work it?");
  });

  it("with OPS_TEMPLATES the offer goes as a template whose buttons work", async () => {
    const h = await staffed({ OPS_TEMPLATES: "1" });
    h.advance(30 * HOUR);
    const [offer] = to(await roster(h, "Ravi Fri 5-11"), RAVI);
    expect(offer).toMatchObject({ kind: "template", name: "shift_offer", params: ["Ravi", "Masala Cafe", "Fri, Oct 23, 5 PM – 11 PM"], buttons: ["ops_yes:1", "ops_no:1"] });
    expect(h.texts(await h.say(RAVI, { templateButton: "ops_yes:1" }))).toContain("You're on");
  });

  it("\"can't work\" reaches an owner whose window is closed, by template", async () => {
    const h = await staffed({ OPS_TEMPLATES: "1" });
    await roster(h, "Ravi Fri 5-11");
    h.advance(30 * HOUR);
    expect(to(await h.say(RAVI, "can't 1"), BOSS)[0]).toMatchObject({ kind: "template", name: "shift_update" });
  });

  it("every template the module sends is defined, with matching params and buttons", async () => {
    const h = await cafe();
    const defs = h.cfg.modules[0]!.templates!(h.cfg);
    expect(defs.map((d) => d.name)).toEqual(["shift_offer", "shift_reminder", "shift_cover", "shift_update"]);
    for (const d of defs) {
      expect(d.body.match(/\{\{\d\}\}/g)).toHaveLength(d.examples.length);
      // Meta refuses a body that starts or ends with a variable.
      expect(d.body).not.toMatch(/^\{\{|\}\}$/);
    }
  });
});

describe("reminders", () => {
  it("reminds once, 3 hours before, and flags people who never answered", async () => {
    const h = await staffed({ OPS_TEMPLATES: "1" });
    await roster(h, "Ravi Tue 5-11");
    h.clock.now = new Date("2026-10-20T17:59:00Z"); // 1:59 PM, shift at 5 PM
    expect(await remind(h)).toEqual([]);
    h.advance(2 * 60 * 1000);
    const out = await remind(h);
    expect(h.texts(to(out, RAVI))).toContain("Reminder, Ravi");
    expect(h.texts(to(out, BOSS))).toContain("Still no answer from Ravi");
    expect(await remind(h)).toEqual([]);
  });

  it("tells the manager when the reminder can't be delivered", async () => {
    const h = await staffed();
    const out = await roster(h, "Ravi Wed 5-11");
    await h.say(RAVI, button(to(out, RAVI), "ops_yes:"));
    h.clock.now = new Date("2026-10-21T16:00:00Z");
    await h.say(BOSS, "SHIFTS");
    h.clock.now = new Date("2026-10-21T18:30:00Z");
    expect(h.texts(to(await remind(h), BOSS))).toContain("couldn't remind Ravi");
  });

  it("a shift offered at the last minute isn't reminded again, and cancelled ones never are", async () => {
    const h = await staffed();
    await roster(h, "Ravi today 10am-2pm\nPriya today 5-11");
    await h.say(BOSS, "SHIFT CANCEL 2");
    h.advance(6.5 * HOUR);
    expect(await remind(h)).toEqual([]);
  });
});

describe("kitchen and team on one number", () => {
  const both = () => harness({ env: { OPS_OWNER_NUMBERS: OWNER } });

  it("the owner's shift messages go to the team module, everything else to the kitchen", async () => {
    const h = await both();
    expect(h.cfg.modules.map((m) => m.name)).toEqual(["kitchen", "ops"]);
    expect(h.texts(await h.say(OWNER, `TEAM ADD ${RAVI} Ravi`))).toContain("Added Ravi");
    expect(h.texts(await h.say(OWNER, "Ravi Fri 5-11"))).toContain("to the team?");
    expect(h.texts(await h.say(OWNER, "HELP"))).toContain("Owner commands");
    expect(h.texts(await h.publishMenu())).toContain("Published");
    expect(h.texts(await h.say(OWNER, "ORDERS"))).not.toContain("didn't get that");
    // Staff get the team module; customers still get the kitchen.
    await h.say(RAVI, "JOIN");
    expect(h.texts(await h.say(RAVI, "SHIFTS"))).toContain("no shifts in the next 7 days");
    expect(h.texts(await h.say(STRANGER, "Order"))).toMatch(/name/i);
  });

  it("staff in the database get messages even while the bot is off for customers", async () => {
    const h = await harness({ env: { OPS_OWNER_NUMBERS: OWNER, BOT_MODE: "shadow" } });
    await h.say(OWNER, `TEAM ADD ${RAVI} Ravi`);
    expect(await h.say(RAVI, "JOIN")).not.toEqual([]);
    expect((await h.db.select().from(outbox).where(eq(outbox.status, "suppressed"))).length).toBe(0);
  });

  it("a customer can't use team commands or forged buttons", async () => {
    const h = await both();
    await h.say(OWNER, `TEAM ADD ${RAVI} Ravi`);
    await roster(h as H, "Ravi Fri 5-11", OWNER);
    for (const m of [`TEAM ADD ${STRANGER} Me`, { replyId: "ops_take:1" }, { replyId: "ops_no:1" }]) await h.say(STRANGER, m);
    expect(await h.db.select().from(teamMembers)).toHaveLength(1);
    expect((await all(h as H))[0]!.status).toBe("offered");
  });

  it("refuses a bad OPS_OWNER_NUMBERS", async () => {
    await expect(cafe({ OPS_OWNER_NUMBERS: testEnv.BOT_NUMBER })).rejects.toThrow(/OPS_OWNER_NUMBERS/);
  });
});
