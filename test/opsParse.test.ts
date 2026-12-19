import { describe, expect, it } from "vitest";
import { parseShiftLine } from "../src/modules/ops/domain/parseShift";
import { formatShift, reminderAt } from "../src/modules/ops/domain/shifts";

const TZ = "America/New_York";
const NOW = new Date("2026-10-19T12:00:00Z"); // Mon 8:00 AM ET
const read = (s: string, now = NOW) => {
  const p = parseShiftLine(s, now, TZ);
  return p && { who: p.who, when: p.error ?? p.slots.map((x) => formatShift(x, TZ)) };
};

describe("shift lines", () => {
  it.each([
    ["Ravi Fri 5-11", "Ravi", ["Fri, Oct 23, 5 PM – 11 PM"]],
    ["Ravi Kumar friday 5pm to 11pm", "Ravi Kumar", ["Fri, Oct 23, 5 PM – 11 PM"]],
    ["shift: Ravi on Fri from 17:00-23:00", "Ravi", ["Fri, Oct 23, 5 PM – 11 PM"]],
    ["Priya tomorrow 9-5", "Priya", ["Tue, Oct 20, 9 AM – 5 PM"]],
    ["Priya today 9-5pm", "Priya", ["Mon, Oct 19, 9 AM – 5 PM"]],
    ["Ravi Sat 10pm-2", "Ravi", ["Sat, Oct 24, 10 PM – 2 AM"]],
    ["Ravi Sat 10-2am", "Ravi", ["Sat, Oct 24, 10 PM – 2 AM"]],
    ["Ravi Sat 12-8", "Ravi", ["Sat, Oct 24, 12 PM – 8 PM"]],
    ["Ravi Sat 11:30-3", "Ravi", ["Sat, Oct 24, 11:30 AM – 3 PM"]],
    ["Ravi Oct 30 5-11", "Ravi", ["Fri, Oct 30, 5 PM – 11 PM"]],
    ["Ravi 10/30 5-11", "Ravi", ["Fri, Oct 30, 5 PM – 11 PM"]],
    ["Ravi Wed, Fri and Sat 5-11", "Ravi", ["Wed, Oct 21, 5 PM – 11 PM", "Fri, Oct 23, 5 PM – 11 PM", "Sat, Oct 24, 5 PM – 11 PM"]],
    ["Ravi Wed-Fri 5-11", "Ravi", ["Wed, Oct 21, 5 PM – 11 PM", "Thu, Oct 22, 5 PM – 11 PM", "Fri, Oct 23, 5 PM – 11 PM"]],
    // It's Monday 8 AM: a 6 AM Monday shift means next week.
    ["Ravi Mon 6am-2pm", "Ravi", ["Mon, Oct 26, 6 AM – 2 PM"]],
  ])("%s", (line, who, when) => expect(read(line)).toEqual({ who, when }));

  it.each(["dal 16oz is 11 now", "today dal, paneer and roti", "Ravi Fri", "Ravi 5-11", "Fri 5-11", "hi", "cutoff 10:30", "add samosa 2 each"])("not a shift: %s", (s) => expect(read(s)).toBeNull());

  it.each([
    ["Ravi next Fri 5-11", /use a date/],
    ["Ravi today 6am-7am", /already started/],
    ["Ravi Feb 30 5-11", /doesn't exist/],
    ["Ravi Oct 1 5-11", /passed or is more than 90/],
    ["Ravi Fri 25-30", /can't read that time/],
    ["Ravi Fri 6am-11pm", /can't read that time/],
  ])("refuses %s", (s, why) => expect(read(s)!.when).toMatch(why));

  it("keeps wall-clock hours across the clock change (Nov 1, 2026)", () => {
    expect(read("Ravi Oct 31 10pm-6am")!.when).toEqual(["Sat, Oct 31, 10 PM – 6 AM"]);
    expect(read("Ravi Nov 2 9-5")!.when).toEqual(["Mon, Nov 2, 9 AM – 5 PM"]);
  });

  it("reminds hours before, or the evening before for early shifts", () => {
    expect(reminderAt(new Date("2026-10-23T21:00:00Z"), 3, TZ).toISOString()).toBe("2026-10-23T18:00:00.000Z");
    expect(reminderAt(new Date("2026-10-23T13:00:00Z"), 3, TZ).toISOString()).toBe("2026-10-23T00:00:00.000Z");
  });
});
