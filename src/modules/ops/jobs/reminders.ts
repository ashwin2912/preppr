import { and, asc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { errFields, log } from "../../../core/lib/log";
import type { Ctx, Deps } from "../ctx";
import { formatShift, reminderAt } from "../domain/shifts";
import { notifyManagers, reached, sendReminder } from "../flows/notify";
import { shifts, teamMembers } from "../schema";

/** Reminders are never more than this far ahead (24 h setting, or the evening before). */
const LOOKAHEAD_MS = 48 * 60 * 60 * 1000;

/**
 * Remind people of their next shift once. Managers hear about the ones nobody
 * confirmed and the ones we couldn't remind. After downtime, anything still
 * ahead goes out late rather than never.
 */
export async function runReminders(deps: Deps): Promise<number> {
  const now = deps.now();
  const due = (
    await deps.db
      .select({ shift: shifts, member: teamMembers })
      .from(shifts)
      .innerJoin(teamMembers, eq(shifts.memberId, teamMembers.id))
      .where(and(inArray(shifts.status, ["offered", "accepted"]), isNull(shifts.remindedAt), gt(shifts.startAt, now), lte(shifts.startAt, new Date(now.getTime() + LOOKAHEAD_MS))))
      .orderBy(asc(shifts.startAt))
  ).filter(({ shift }) => reminderAt(shift.startAt, deps.cfg.ops.remindHours, deps.cfg.tz) <= now);
  let n = 0;
  for (const { shift, member } of due) {
    const cause = `ops_remind:${shift.id}:${member.id}`;
    const ctx: Ctx = { ...deps, out: { prefix: cause, n: 0 } };
    try {
      const ok = reached(await sendReminder(ctx, member, shift));
      const what = `${member.name}, ${formatShift(shift, deps.cfg.tz)} (#${shift.id})`;
      if (!ok) await notifyManagers(ctx, `⚠️ I couldn't remind ${what}. Please check with them`, [], cause);
      else if (shift.status === "offered") await notifyManagers(ctx, `⏳ Still no answer from ${what}`, [], cause);
      // Last, so a crash before this repeats the step; the keys above stop a second message.
      await deps.db.update(shifts).set({ remindedAt: now }).where(eq(shifts.id, shift.id));
      n++;
    } catch (e) {
      log.error("shift reminder failed", { shift: shift.id, ...errFields(e) });
    }
  }
  return n;
}
