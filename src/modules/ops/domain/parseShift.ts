import { addDays, localDate, zonedInstant } from "../../../core/lib/time";

/** One dated shift, before anyone is told about it. */
export type Slot = { startAt: Date; endAt: Date };
/** `who` as typed; the caller matches it to the team. `error`: clearly a shift line, but not usable as written. */
export type ParsedShift = { who: string; slots: Slot[]; error?: string };

/** Furthest ahead a shift can be, so a mistyped date can't land next year. */
export const MAX_DAYS_AHEAD = 90;
const MAX_SLOTS = 14;

const DOW = "(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)";
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const DAY_TAIL = new RegExp(
  `(?:^|[\\s,&]+)(?:(${DOW})\\s*(?:-|–|to)\\s*(${DOW})|(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})/(\\d{1,2})|(today|tomorrow|tmrw|${DOW}))$`,
  "i",
);
const CLOCK = "(\\d{1,2})(?:[:.](\\d{2}))?\\s*([ap])?\\.?m?\\.?";
const RANGE_TAIL = new RegExp(`[\\s,:]+(?:from\\s+)?${CLOCK}\\s*(?:-|–|to|till|until)\\s*${CLOCK}$`, "i");

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dowIndex = (w: string) => DAYS.indexOf(w.slice(0, 3).toLowerCase());
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/**
 * Start and end as minutes after the start day's midnight (end may pass 1440).
 * Without am/pm: a start of 7–11 is morning, 12 and 1–6 afternoon, and the end
 * is the next time the clock shows that hour ("5-11" = 5 PM–11 PM, "9-5" = 9
 * AM–5 PM). The manager sees the result with AM/PM before anything is sent.
 */
export function parseRange(h1: string, m1: string | undefined, p1: string | undefined, h2: string, m2: string | undefined, p2: string | undefined): { start: number; end: number } | null {
  const [sh, sm, eh, em] = [Number(h1), Number(m1 ?? 0), Number(h2), Number(m2 ?? 0)];
  if (sm > 59 || em > 59 || sh > 23 || eh > 24) return null;
  const ap = [p1?.toLowerCase(), p2?.toLowerCase()];
  let start: number;
  let end: number;
  if (sh > 12 || eh > 12 || sh === 0 || eh === 0) {
    // 24-hour clock; "17-11pm" mixes the two and is refused.
    if (ap[0] || ap[1]) return null;
    start = sh * 60 + sm;
    end = (eh % 24) * 60 + em;
    if (end <= start) end += 1440;
  } else {
    const dial = (h: number, m: number) => (h % 12) * 60 + m;
    const at = (h: number, m: number, half: string) => dial(h, m) + (half === "p" ? 720 : 0);
    if (ap[1]) {
      end = at(eh, em, ap[1]);
      if (ap[0]) start = at(sh, sm, ap[0]);
      else {
        // The closest such time before the end: "5-11pm" = 5 PM, "9-5pm" = 9 AM, "10-2am" = 10 PM.
        start = dial(sh, sm);
        const gap = (((end - start) % 720) + 720) % 720 || 720;
        start = (((end - gap) % 1440) + 1440) % 1440;
      }
      if (end <= start) end += 1440;
    } else {
      start = at(sh, sm, ap[0] ?? (sh >= 7 && sh <= 11 ? "a" : "p"));
      end = start + ((((dial(eh, em) - start) % 720) + 720) % 720 || 720);
    }
  }
  return end - start > 16 * 60 ? null : { start, end };
}

/**
 * Strict reader for "Ravi Fri 5-11", "Priya Mon-Fri 9am-5pm", "Ravi Mon, Wed
 * 17:00-23:00", "Ravi Dec 18 5-11". Null when the line isn't a shift at all (no
 * day or no time range), so other chat falls through.
 */
export function parseShiftLine(line: string, now: Date, tz: string): ParsedShift | null {
  let rest = line.trim().replace(/^(?:add\s+)?shifts?\b\s*:?\s*/i, "").replace(/\s+/g, " ").replace(/[.!]$/, "");
  const r = rest.match(RANGE_TAIL);
  if (!r) return null;
  rest = rest.slice(0, r.index).trim();

  const today = localDate(now, tz);
  const todayIdx = new Date(`${today}T12:00:00Z`).getUTCDay();
  const nextDow = (i: number) => addDays(today, (i - todayIdx + 7) % 7);
  const range = parseRange(r[1]!, r[2], r[3], r[4]!, r[5], r[6]);
  const slot = (date: string): Slot => {
    const s = range!;
    return { startAt: zonedInstant(date, hhmm(s.start), tz), endAt: zonedInstant(addDays(date, Math.floor(s.end / 1440)), hhmm(s.end % 1440), tz) };
  };
  const passed = (date: string) => !!range && slot(date).startAt <= now;

  const dates: string[] = [];
  let found = 0;
  let badDate = false;
  for (let d = rest.match(DAY_TAIL); d; d = rest.match(DAY_TAIL)) {
    found++;
    rest = rest.slice(0, d.index).replace(/[\s,]+(?:and|on)$/i, "").trim();
    if (d[1] && d[2]) {
      const from = dowIndex(d[1]);
      let first = nextDow(from);
      if (passed(first)) first = addDays(first, 7);
      for (let i = (dowIndex(d[2]) - from + 7) % 7; i >= 0; i--) dates.push(addDays(first, i));
    } else if (d[3] || d[5]) {
      const month = d[3] ? MONTHS.indexOf(d[3].slice(0, 3).toLowerCase()) + 1 : Number(d[5]);
      const day = Number(d[4] ?? d[6]);
      const iso = (y: number) => `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      let date = iso(Number(today.slice(0, 4)));
      if (date < today) date = iso(Number(today.slice(0, 4)) + 1);
      const real = new Date(`${date}T12:00:00Z`);
      if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== date) badDate = true;
      else dates.push(date);
    } else {
      const w = d[7]!.toLowerCase();
      if (w === "today") dates.push(today);
      else if (w === "tomorrow" || w === "tmrw") dates.push(addDays(today, 1));
      else {
        const date = nextDow(dowIndex(w));
        dates.push(passed(date) ? addDays(date, 7) : date);
      }
    }
  }
  const who = rest.replace(/[\s,:]+$/, "").replace(/\s+on$/i, "");
  if (!found || !who) return null;
  const fail = (error: string): ParsedShift => ({ who, slots: [], error });
  if (/\s(?:next|this|last)$/i.test(who)) return fail("use a date instead, like *Dec 18*");
  if (badDate) return fail("that date doesn't exist");
  if (!range) return fail("I can't read that time (or it's over 16 hours), try *5pm-11pm*");
  const unique = [...new Set(dates)].sort();
  if (unique.length > MAX_SLOTS) return fail(`too many days, ${MAX_SLOTS} at most`);
  if (unique.some(passed)) return fail("that time has already started");
  if (unique.some((d) => d > addDays(today, MAX_DAYS_AHEAD))) return fail(`that date has passed or is more than ${MAX_DAYS_AHEAD} days away`);
  return { who, slots: unique.map(slot) };
}
