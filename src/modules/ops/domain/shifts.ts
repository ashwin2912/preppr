import { formatInTimeZone } from "date-fns-tz";
import { addDays, localDate, zonedInstant } from "../../../core/lib/time";
import type { Member, Shift } from "../schema";

const clock = (d: Date, tz: string) => formatInTimeZone(d, tz, "h:mm a").replace(":00", "");

/** "5 PM – 11 PM" */
export const formatHours = (s: { startAt: Date; endAt: Date }, tz: string) => `${clock(s.startAt, tz)} – ${clock(s.endAt, tz)}`;
/** "Fri, Dec 18, 5 PM – 11 PM" */
export const formatShift = (s: { startAt: Date; endAt: Date }, tz: string) => `${formatInTimeZone(s.startAt, tz, "EEE, MMM d")}, ${formatHours(s, tz)}`;

export const overlaps = (a: { startAt: Date; endAt: Date }, b: { startAt: Date; endAt: Date }) => a.startAt < b.endAt && b.startAt < a.endAt;

/**
 * When to remind: `hours` before the start, or 8 PM the evening before when
 * that would be earlier than 8 AM.
 */
export function reminderAt(startAt: Date, hours: number, tz: string): Date {
  const at = new Date(startAt.getTime() - hours * 60 * 60 * 1000);
  if (Number(formatInTimeZone(at, tz, "H")) >= 8) return at;
  return zonedInstant(addDays(localDate(at, tz), -1), "20:00", tz);
}

const MARK: Record<Shift["status"], string> = {
  offered: "⏳ no answer yet",
  accepted: "✅",
  declined: "❌ needs cover",
  open: "📣 offered to the team",
  cancelled: "cancelled",
};

/** Shifts by day, for managers (with names) or for one person. */
export function formatSchedule(rows: { shift: Shift; member: Member }[], tz: string, names: boolean): string {
  const out: string[] = [];
  let day = "";
  for (const { shift, member } of rows) {
    const d = formatInTimeZone(shift.startAt, tz, "EEE, MMM d");
    if (d !== day) out.push(`${out.length ? "\n" : ""}*${d}*`);
    day = d;
    const needsCover = shift.status === "declined" || shift.status === "open";
    out.push(`#${shift.id} ${formatHours(shift, tz)}${names ? ` ${needsCover ? `(was ${member.name})` : member.name}` : ""} ${MARK[shift.status]}`);
  }
  return out.join("\n");
}
