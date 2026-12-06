import { and, count, eq, gt, gte, inArray, isNull, like, lt, lte, ne, notExists } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { outbox, waStatuses } from "../../../core/db/schema";
import { menus, payments } from "../schema";
import type { Deps } from "../ctx";
import type { WatchdogTools } from "../../../core/module";
import { addDays, localDate, zonedInstant } from "../../../core/lib/time";
import { send } from "../../../core/wa/send";
import { lastInboundWebhookAt } from "../../../core/jobs/watchdog";

export const SUMMARY_GRACE_MS = 30 * 60 * 1000;
export const UNVERIFIED_MS = 24 * 60 * 60 * 1000;
export const UNDELIVERED_MS = 15 * 60 * 1000;

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Kitchen checks for runWatchdog: cutoff summary, menu, webhooks while ordering is open, payments. */
export async function kitchenWatchdog(deps: Deps, { alert, opsAlert, firstTime, fired }: WatchdogTools): Promise<void> {
  const { db, cfg } = deps;
  const now = deps.now();
  const today = localDate(now, cfg.tz);

  // Summary not delivered well after cutoff (owner's 24h window probably closed).
  const late = await db
    .select({ id: menus.id, date: menus.date })
    .from(menus)
    .where(
      and(
        eq(menus.status, "closed"),
        isNull(menus.summarySentAt),
        lte(menus.cutoffAt, new Date(now.getTime() - SUMMARY_GRACE_MS)),
        gte(menus.date, addDays(today, -1)),
      ),
    );
  for (const m of late)
    await alert("summary_late", String(m.id), "cutoff summary not delivered 30 min after cutoff", { menuId: m.id, date: m.date });

  // Summary handed to WhatsApp but never reached the owner's phone.
  const [{ n: undelivered }] = (await db
    .select({ n: count() })
    .from(outbox)
    .where(
      and(
        like(outbox.idemKey, "cutoff:%"),
        eq(outbox.status, "done"),
        lt(outbox.sentAt, new Date(now.getTime() - UNDELIVERED_MS)),
        gt(outbox.sentAt, new Date(now.getTime() - UNVERIFIED_MS)),
        notExists(
          db
            .select({ x: waStatuses.waMessageId })
            .from(waStatuses)
            .where(and(eq(waStatuses.waMessageId, outbox.waMessageId), inArray(waStatuses.status, ["delivered", "read"]))),
        ),
      ),
    )) as [{ n: number }];
  if (Number(undelivered) > 0)
    await alert("summary_undelivered", today, "cutoff summary sent but not delivered to the owner's phone after 15 min", {
      messages: Number(undelivered),
    });

  // No menu published by the expected time on a kitchen day.
  const dow = DAY_NAMES[Number(formatInTimeZone(now, cfg.tz, "i")) % 7]!;
  if (cfg.kitchenDays.includes(dow) && now >= zonedInstant(today, cfg.menuExpectedBy, cfg.tz)) {
    const [m] = await db.select({ id: menus.id }).from(menus).where(and(eq(menus.date, today), ne(menus.status, "draft")));
    if (!m) await alert("no_menu", today, `no menu published by ${cfg.menuExpectedBy}`, { date: today });
  }

  // Ordering is open but no webhook (of any kind) for a while: webhook URL, tunnel or key broken.
  const [open] = await db
    .select({ createdAt: menus.createdAt, cutoffAt: menus.cutoffAt })
    .from(menus)
    .where(and(eq(menus.date, today), eq(menus.status, "active"), gt(menus.cutoffAt, now)));
  // Owner-only: customers never write to this number, so silence is normal.
  if (open && !cfg.ownerOnly) {
    const quietMs = cfg.watchdogNoInboundMin * 60 * 1000;
    const last = await lastInboundWebhookAt(db);
    const since = Math.max(open.createdAt.getTime(), last?.getTime() ?? 0);
    if (now.getTime() - since > quietMs)
      await opsAlert("no_inbound", `${today}:${Math.floor(now.getTime() / quietMs)}`, `No WhatsApp webhooks for ${cfg.watchdogNoInboundMin} min while ordering is open. Check the tunnel, webhook URL and key (pnpm wa:check).`, {
        lastInboundAt: last?.toISOString() ?? null,
      });
  }

  // Reported payments nobody has verified for a day: nudge the owner on WhatsApp, once a day.
  const [{ n: unverified }] = (await db
    .select({ n: count() })
    .from(payments)
    .where(and(eq(payments.status, "pending"), lt(payments.createdAt, new Date(now.getTime() - UNVERIFIED_MS))))) as [{ n: number }];
  if (Number(unverified) > 0 && (await firstTime(`nudge:payments_unverified:${today}`))) {
    for (const owner of cfg.ownerNumbers)
      await send(
        { ...deps, out: { prefix: `watchdog:payments:${today}:${owner}`, n: 0 } },
        { kind: "text", to: owner, body: `💵 ${unverified} reported payment(s) waiting more than a day for you to verify. Send *PENDING* to see them.` },
      );
    fired.push("payments_unverified");
  }
}
