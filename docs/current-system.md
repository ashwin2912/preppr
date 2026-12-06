# Current system (as deployed, 2026-11-29)

Customers order by **chatting with the bot** on WhatsApp; the owner runs the day from WhatsApp and a kitchen web page. Runs on Meta's test number for now (≤5 verified numbers). Overview: [`README.md`](README.md).

## Pieces

| Piece | What it does | Code |
|---|---|---|
| Preppr app (Railway) | One Node process: HTTP routes + in-process worker (inbox/outbox, periodic jobs) | `src/index.ts`, `src/core/app.ts`, `src/core/jobs/worker.ts` |
| Customer chat | Onboarding (name → full address → route), order parse (strict rules, then model), confirm/change/cancel, totals in code | `src/modules/kitchen/flows/onboarding.ts`, `customer.ts`, `src/modules/kitchen/llm/rules.ts` |
| Routes | Route name → zips/towns (kv `routes`); route from the address's zip, then town; unsure = "No route" | `src/modules/kitchen/domain/routes.ts`, `src/modules/kitchen/flows/routes.ts` |
| Owner on WhatsApp | Plain chat for dishes and menus (Save/Publish previews); `/how /what /orders /routes /route /message /app`, `CLOSE`, `SUMMARY`, payments, `BOT OFF` | `src/modules/kitchen/flows/ownerChat.ts`, `ownerDay.ts`, `owner.ts`, `catalog.ts` |
| Kitchen page | `/admin/kitchen` (link from `/app`, 30-day cookie). Today: menu + cutoff, broadcast to copy, sales, what to make, orders by route (route picker per order). Dishes. Routes. Customers | `src/modules/kitchen/admin/kitchen.ts` |
| Cutoff summary | Kitchen totals + delivery list by route, to the owner on `CLOSE` (or `/jobs/cutoff`) | `src/modules/kitchen/domain/summary.ts`, `src/modules/kitchen/jobs/cutoff.ts` |
| Google Sheet | Read-only export every ~30 s; off until configured | `src/modules/kitchen/jobs/sheetSync.ts` |
| Model | Groq `openai/gpt-oss-120b`, only when the strict parsers aren't sure | `src/modules/kitchen/llm/*` |

## Flow of a day

1. Owner: `today dal, paneer, roti cutoff 10:30` → **Publish** (or tick dishes + cutoff on the kitchen page). The bot replies with a broadcast to forward; it links to the bot's chat.
2. Customer: taps the link, types `2 dal, 3 roti` → sees the priced summary → **Confirm**. First time: name + full address first.
3. Owner: `/how`, `/what`, `/orders` (by route) or the kitchen page during the morning.
4. Cutoff: the menu stops taking orders. Owner sends **CLOSE** for the summary.
5. Delivery: `/route North` → forward the list to that driver.

## HTTP routes

| Route | Purpose |
|---|---|
| `/webhook`, `/webhooks/whatsapp` | Meta webhook (HMAC verified, raw body stored, then worker) |
| `/admin/kitchen/*`, `/admin`, `/admin/c/:phone` | Kitchen page; read-only chat viewer |
| `/order*` | Order page (only used with `ORDER_CHANNEL=page`) |
| `/`, `/privacy`, `/data-deletion`, `/signup*` | Public pages, Embedded Signup |
| `/healthz`, `/readyz`, `/health` | Liveness, DB readiness, watchdog report |
| `/jobs/cutoff`, `/internal/cutoff` | Bearer-protected cutoff job (no cron yet) |

## Known limits

- Test number only; user token, not a system-user token (expires 2027-01-06).
- Chat ordering has run only against fakes before this deploy.
- No cutoff cron, uptime alert, Sentry DSN, or backups beyond Neon's restore window.
