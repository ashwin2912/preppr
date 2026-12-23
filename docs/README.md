# Preppr docs

**New here? Read [start-here.md](start-here.md). Deploying for another business? Follow [deploy-new-business.md](deploy-new-business.md).**

This page covers **what's running for the kitchen right now**, where every piece of data lives, and what's next. The repo README (`../README.md`) has the product overview.

## What's running (since 2026-11-29)

Everything happens on WhatsApp, plus one web page for the owner:

1. **Customers order in plain chat** with the bot ("2 dal, 3 roti"). New customers give their name and full address once; the bot picks their delivery route from the zip or town. Today this runs on Meta's **test number**, so only the ≤5 verified numbers can use it (kitchen staff playing customers). → [`kitchen-test-day.md`](kitchen-test-day.md)
2. **The owner runs the day from WhatsApp** (personal number in `OWNER_NUMBERS`): dishes and the daily menu by plain chat, then `/how`, `/what`, `/orders`, `/routes`, `/route <name>`, `CLOSE`. → [`owner-assistant.md`](owner-assistant.md)
3. **The kitchen page** (`/app` sends the link): Today (menu, sales, what to make, orders grouped by route), Dishes, Routes (zips/towns per route, customers with no route), Customers.
4. **Google Sheet (optional):** a read-only copy of orders, customers and payments, refreshed every ~30 s. Off until `GOOGLE_SERVICE_ACCOUNT_JSON` and `SHEET_ID` are set. → [`google-sheet-setup.md`](google-sheet-setup.md)

WhatsForm was removed on 2026-11-29 (code, `/wf.js`, `/public/menu.json`, the webhook and the `form_responses` table, migration `0011`). The `/order` web page is still in the code behind `ORDER_CHANNEL=page`, off.

```mermaid
flowchart LR
  C[Customer] -- "chat: order, change, cancel" --> TN[WhatsApp number<br/>Meta Cloud API]
  O[Owner's phone] -- "menu by chat, /how /what /routes /route, CLOSE" --> TN
  TN -- webhook --> APP[Preppr app<br/>Railway]
  APP -- replies --> TN
  O -- "/app link" --> KP[Kitchen page<br/>/admin/kitchen]
  KP --- APP
  APP --- DB[(Neon Postgres)]
  APP -. "every 30 s, if set up" .-> GS[Google Sheet]
  APP -. "loose text only" .-> LLM[Groq model]
```

Rules that hold everywhere: **money is computed in code** from the menu, never by the model. **Nothing the model reads about dishes is saved** until the owner taps Save/Publish.

## Where things run

| What | Where | Notes |
|---|---|---|
| App | Railway project `preppr`, service `preppr`, `https://preppr.vybd.ai` (Hobby), since 2026-12-21. Deploy: `sh scripts/railway-push-env.sh .env.railway`, then `railway up --service preppr` | Render `preppr-kitchen` is **suspended** (kept as a fallback, [deploy-render.md](deploy-render.md)); resume it only after pointing the webhook back. Status of the move: [tech-provider.md](tech-provider.md) "Railway + coexistence test". |
| Database | Neon project `vybd` (`weathered-grass-18825116`), branch `production`, direct URL in `DATABASE_URL` | Free plan. Migrations run at app start. |
| WhatsApp | Meta app `Preppr`. Webhook: `https://preppr.vybd.ai/webhooks/whatsapp`, with `messages`, `smb_message_echoes`, `history` and `smb_app_state_sync` (2026-12-21) | Next: a spare WhatsApp Business app number through `/signup` (coexistence). The test number's ids are not in `.env.railway`. |
| Model | Groq `openai/gpt-oss-120b` (`LLM_PROVIDER=openai`) | Free tier. Only used when the strict code parser isn't sure. |
| Secrets | `.env.railway` (gitignored, mode 600) → Railway variables | Never paste values in chat. `.env.render` and `.env.assistant` are older copies. |
| Mode | `BOT_MODE=shadow`, `WA_COEXISTENCE=1`, `OWNER_ONLY=0`, `ORDER_CHANNEL=bot` | Shadow until the coexistence smoke test passes. `BOT OFF` from the owner stops customer replies. |

No cron calls `/jobs/cutoff` on Railway: the owner sends **CLOSE** (or the menu just stops taking orders at its cutoff; **SUMMARY** any time).

## Where data lives

Neon Postgres (`src/core/db/schema.ts` for messaging tables, `src/modules/kitchen/schema.ts` for the kitchen's):

| Table | What |
|---|---|
| `products` | Dishes: name, sizes `[{label, price_cents}]` |
| `menus` | One per date: items (one per dish+size), cutoff, status |
| `orders` | Chat orders (and `/order` page orders if that's switched on), lines priced in code |
| `customers` | Phone, name, `area` (= delivery route), `address_note` (full address) |
| `payments` | Payments reported/verified (`PAID`, `VERIFY`) |
| `kv` | `routes` (route name → zips/towns), drafts, alert markers |
| `messages`, `raw_webhooks`, `inbox`, `outbox`, `wa_statuses` | Every WhatsApp message in/out |

## Backlog (in order)

**Before real customers**
1. Kitchen test day on the test number ([`kitchen-test-day.md`](kitchen-test-day.md)); collect feedback.
2. Google Sheet: set it up if the kitchen wants it.
3. Rotate the Groq key (it was pasted in chat).
4. Tech Provider approval, then the owner's own number (coexistence, [`coexistence-setup.md`](coexistence-setup.md)).

**Soon**
5. Put the permanent WhatsApp token in Render's environment group and redeploy; replies fail until then.
6. Uptime alert on `/healthz`, `SENTRY_DSN` on Render.
7. Render Starter plan, so the service doesn't sleep.
8. A cron for `/jobs/cutoff` (Railway cron or Cloudflare Worker in `deploy/pilot/`).
9. Stop order within a route (today sorted by address).

**Later**
10. Postgres CI job and backups beyond Neon's restore window.

## Other docs

| Doc | For |
|---|---|
| [`current-system.md`](current-system.md) | One-page snapshot of what's deployed |
| [`kitchen-test-day.md`](kitchen-test-day.md) | Running a test day with kitchen staff |
| [`owner-assistant.md`](owner-assistant.md) | Owner chat, commands, kitchen page |
| [`google-sheet-setup.md`](google-sheet-setup.md) | Sheet export setup |
| [`meta-setup.md`](meta-setup.md), [`tech-provider.md`](tech-provider.md) | Meta app, test number, Tech Provider |
| [`coexistence-setup.md`](coexistence-setup.md) | Bot on the owner's own number (next) |
| [`order-page.md`](order-page.md) | The `/order` web page (built, off) |
| [`shopify-alerts.md`](shopify-alerts.md) | New-order alerts for a Shopify store's staff (built, not deployed) |
| [`shopify-deploy.md`](shopify-deploy.md) | Runbook: the store-only copy (own service, database, number) |
| [`deploy.md`](deploy.md), [`runbook.md`](runbook.md), [`monitoring.md`](monitoring.md) | Deploy and operations |
| [`deployment-plan.md`](deployment-plan.md), [`production-readiness.md`](production-readiness.md) | Longer-term plan and launch checklist |
| [`360dialog.md`](360dialog.md), [`backup-orders.md`](backup-orders.md) | Provider and tool references |
