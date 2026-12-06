# Kitchen test day (chat ordering + routes)

A dry run of the full day on the Meta **test number**, before the Tech Provider app is approved. Kitchen staff play customers by chatting with the bot; the owner runs the day from WhatsApp and the kitchen page.

## Setup (once, before the test)

1. Meta app → WhatsApp → API Setup → "To": add each tester's number (max 5, each confirms a code). The owner's personal number is one of them, and must also be in `OWNER_NUMBERS`.
2. Env (Railway, already set 2026-11-29): `OWNER_ONLY=0`, `ORDER_CHANNEL=bot`, `BOT_MODE=live`, `CUTOFF_TIME` as the kitchen uses. Changes: `sh scripts/railway-push-env.sh` then `railway up`.
3. Owner: send `/app`, open **Routes**, one line per route with its zips and towns, e.g.
   ```
   North: 08817, 08820, Edison
   South: 08854, Piscataway
   ```
   Saving also gives existing customers a route from their saved address (never overwrites one set by hand).
4. Each tester sends **hi** once from their phone (opens the 24 h window).

No cutoff cron runs on Railway: the owner sends **CLOSE** to stop orders and get the summary (or **SUMMARY** any time).

## The day

| Who | What to try |
|---|---|
| Owner | Dishes: `/app` → Dishes, or chat `dal 8oz is 6, 16oz is 10`. Menu: `today dal, paneer, roti` → Publish (or tick sizes on the kitchen page). |
| Testers | `Order` → name → **full address with zip** → `2 dal 1 roti` → Confirm. Then change it (`make it 3 roti`), and one tester cancels. Use real-looking addresses on different routes, plus one with a zip on no route. |
| Owner | `/how`, `/what` (what to make), `/orders` (grouped by route), `/routes` (count per route), `/route North` (driver list to forward), `/route +1201… South` (move a customer). |
| Owner | Kitchen page → Today: orders under route headings, chips jump to a route, the route dropdown on an order moves that customer. Routes tab: customers with no route. |
| Owner | `CLOSE` → summary with kitchen totals and the delivery list by route. |

If the bot misbehaves: **BOT OFF** stops all customer replies (orders are still recorded); **BOT ON** restarts.

## Feedback to collect

- Setting the menu: chat or page, which felt faster? Anything missing (sold out, limits per dish)?
- Is the route list what a driver needs (order, phone, address, dishes)? Order within a route by address OK, or do they want a set stop order?
- Did any address get the wrong route or no route? Which zips/towns to add.
- Messages customers found confusing.
- What they'd check on WhatsApp vs. the page.

## After

Remove test orders on the kitchen page (**remove**). Test customers stay in Customers; they don't affect real ones. To stop the bot answering customers without a deploy: **BOT OFF** (owner). To answer owners only: `OWNER_ONLY=1`, push env, `railway up`.
