import { eq } from "drizzle-orm";
import { messages } from "../../../core/db/schema";
import { customers } from "../schema";
import type { Ctx } from "../ctx";
import { log } from "../../../core/lib/log";
import { sendText } from "../../../core/wa/send";
import type { Incoming } from "../../../core/wa/types";
import type { InboundInfo } from "../../../core/module";
import { currentMenu, ordersOpen } from "../domain/menu";
import { handleCustomer, sendMenu } from "./customer";
import { asksToOrder, handleOnboarding, needsOnboarding } from "./onboarding";
import { getState, tagIntent } from "../../../core/inbound/state";

/**
 * Anyone who isn't an owner or store staff: owner-only mode, blocked,
 * takeover, unknown senders on a shared number, onboarding, then ordering.
 */
export async function handleCustomerInbound(ctx: Ctx, msg: Incoming, info: InboundInfo) {
  const { markRead, profileName } = info;
  if (ctx.cfg.ownerOnly) {
    log.info("owner-only mode, not an owner", { phone: msg.phone });
    await tagIntent(ctx, msg.id, "owner_only_ignored");
    return;
  }

  const now = ctx.now();
  await ctx.db.update(customers).set({ lastInboundAt: now }).where(eq(customers.phone, msg.phone));
  let [customer] = await ctx.db.select().from(customers).where(eq(customers.phone, msg.phone));

  if (customer?.status === "blocked") {
    await ctx.db.update(messages).set({ intent: "blocked" }).where(eq(messages.waMessageId, msg.id));
    return;
  }

  if (customer?.humanTakeoverUntil && customer.humanTakeoverUntil > now) {
    log.info("takeover active, bot silent", { phone: msg.phone });
    await ctx.db.update(messages).set({ intent: "takeover_silent" }).where(eq(messages.waMessageId, msg.id));
    return;
  }

  const st = await getState(ctx, msg.phone);
  // On a shared number, friends and suppliers write too: only numbers asking to order get sign-up.
  if (!customer && ctx.cfg.unknownSenders === "order_only" && !st.state.startsWith("onboarding_") && !asksToOrder(msg)) {
    log.info("unknown sender, bot silent", { phone: msg.phone });
    await tagIntent(ctx, msg.id, "unknown_silent");
    return;
  }
  await markRead();

  // Known customers imported without a name get their WhatsApp profile name.
  if (customer && !customer.name && profileName) {
    [customer] = await ctx.db
      .update(customers)
      .set({ name: profileName, updatedAt: now })
      .where(eq(customers.phone, msg.phone))
      .returning();
  }

  if (needsOnboarding(customer ?? null) || st.state.startsWith("onboarding_")) {
    const done = await handleOnboarding(ctx, msg, customer ?? null, st);
    if (!done) return;
    const menu = await currentMenu(ctx.db, now, ctx.cfg.tz);
    if (menu && ordersOpen(menu, now)) await sendMenu(ctx, msg.phone, menu);
    else await sendText(ctx, msg.phone, "Ordering is closed right now — the menu comes out each morning 🙏");
    return;
  }
  [customer] = await ctx.db.select().from(customers).where(eq(customers.phone, msg.phone));
  await handleCustomer(ctx, msg, customer!, st);
}
