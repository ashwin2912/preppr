# Preppr

WhatsApp ordering assistant for small kitchens. Customers order in plain chat ("2 dal aur 4 roti, no onion"), Preppr turns that into an itemized order with a total and a Confirm button, and at cutoff the kitchen gets what to cook and a delivery list grouped by area.

Built for a home-style tiffin service doing ~500 orders a day. The bot runs on the kitchen's **existing WhatsApp Business number** through the official Cloud API (Meta calls this *coexistence*): customers keep ordering in the chat they already use, and the owner keeps the Business app and sees every bot reply in it. Node 20 + TypeScript, Hono, Postgres (Drizzle), and an LLM for reading messy order text; prices and totals are always computed in code.

- **Ordering in chat:** onboarding (name, area, address), free-text orders in English/Hindi/Hinglish, edits, cancel, "same as yesterday", Confirm/Change buttons.
- **Owner commands over WhatsApp:** from the owner's personal number to the business number: `MENU` to publish the day's menu, `SUMMARY`, `ORDERS`, `CLOSE`, `OPEN`, `RESUME`, plus payment and opt-in commands.
- **Daily menu push (replaces broadcast lists):** opted-in customers get the menu in chat, or a utility "ordering is open" template when their 24-hour window is closed.
- **Shares the chat with the owner:** when the owner types to a customer in the app, the bot steps back for that customer. People who aren't ordering (friends, suppliers) get no bot reply.
- **Google Sheet:** orders (a tab per day, with kitchen totals), customers with balances, and payments, synced about every 30 s.
- **Payments and balances:** customers report payments in chat ("paid $20 zelle"); the owner verifies with one tap. One ledger covers pay-per-order and prepaid customers.
- **Cutoff summary:** kitchen totals per item, deliveries by area, unconfirmed drafts, anything that needs a human.
- **Safe by default:** webhook signature check, idempotent message handling, per-customer locking, free-form replies only inside WhatsApp's free 24-hour window. The one template is the utility menu push, sent only to customers who opted in.
- **Any model:** Claude by default; any OpenAI-compatible API (OpenRouter, Hugging Face, Ollama) for testing.

- **Orders without the bot:** `preppr-orders`, a one-file Mac tool, reads the day's orders from the WhatsApp Business chats in the owner's iPhone backup and writes a spreadsheet. See [Orders from the iPhone backup](#orders-from-the-iphone-backup-mac).

Roadmap: thermal-printed route sheets, sales history, and prep forecasting.

## How it works

One number, two front ends. The kitchen's WhatsApp Business number stays in the **Business app** on the owner's phone and is also connected to the **Cloud API** (coexistence, `WA_COEXISTENCE=1`). Customers message that number as they always have; the bot answers the ones who are ordering, and the owner sees the whole conversation in the app.

- **Owner:** sends commands from a **personal** WhatsApp number (`OWNER_NUMBERS`) to the business number. Alerts and the cutoff summary arrive there.
- **Owner replies by hand** in the Business app whenever they like. Meta echoes those messages to the bot (`smb_message_echoes`), and the bot pauses for that customer for 4 hours (or until `RESUME`).
- **Unknown numbers** get no bot reply unless they ask to order ("order", "menu", "tiffin"), so friends, family and suppliers are left to the owner and stay unread in the app.
- **Daily menu:** broadcast lists are disabled on a coexistence number, so the bot sends the menu itself to opted-in customers (`src/modules/kitchen/jobs/menuPush.ts`).
- **Cost:** replies inside the 24-hour customer-service window are free, and every free-form send goes through `src/core/wa/send.ts`, which refuses (and logs) outside that window. The only paid message is the `daily_order_open` utility template, for opted-in customers whose window is closed. It never lists dishes or prices, because Meta blocks marketing templates to US numbers.
- **Onboarding** the number to the API is done once through Meta's Embedded Signup (as a Tech Provider or through a BSP), then `pnpm wa:sync` within 24 h pulls contacts and up to 6 months of chat history.

Setup, template wording, onboarding day and smoke test: [docs/coexistence-setup.md](docs/coexistence-setup.md).

## How a day runs

1. From their personal WhatsApp, the owner messages the business number: `MENU Mon: Dal makhani 6, Jeera rice 4, Roti 1 each, Paneer bhurji 7. Cutoff 10:30`
2. Bot replies with a preview + **Publish** / **Edit**. Publish opens ordering and asks "Send the menu to N customers who asked for it?", plus an order link (`wa.me/<number>?text=ORDER`) for the owner's Status or groups.
3. **Send menu:** customers who messaged in the last 24 h get the menu as a normal message (free); other opted-in customers get the `daily_order_open` utility template, whose **See menu** button opens the chat and brings the menu. Each customer gets it once per menu.
4. Customers type their order in the usual chat ("2 dal, 3 roti") → itemized summary with total → **Confirm ✅** / **Change ✏️**. Known customers (imported from the owner's contacts, or added with `ADD`) are never asked anything. Only numbers the kitchen doesn't know, and who ask to order, get the short sign-up (name, area, delivery note) first. After a first confirmed order the bot asks once whether they want the daily menu.
5. The owner can jump into any chat from the Business app; the bot steps back for that customer.
6. At cutoff, the scheduler hits `/jobs/cutoff`: the menu closes and the owner gets kitchen totals, a delivery list grouped by area, unconfirmed drafts, and anything flagged.

Owner commands: `MENU …`, `SUMMARY`, `ORDERS`, `CLOSE`, `OPEN [11:30]`, `RESUME <number>`, `CHATS`, `OPTIN <number|ALL>`, `OPTOUT <number>`, `HELP`. Customers can send `STOP` / `START` for the daily menu.

Customers: the owner can share contact cards from their personal WhatsApp to the business number (📎 → Contact) to add regulars in bulk. `ADD <number> [name]` adds one, and `NAME` / `AREA` / `NOTE <number> <value>` fill in details. Known customers without a name get their WhatsApp profile name automatically. Customers without an area are listed under "No area" until the owner sets one.

Payments: customers can just say "paid $20 on zelle". The bot records it as **to verify**, thanks them, and sends the owner **Verify ✅ / Reject ❌** buttons. Balance = confirmed orders − verified payments (negative = prepaid credit), shown on order confirmation when something is due. Owner commands: `PENDING`, `VERIFY <#>`, `REJECT <#>`, `PAID <number> <amount> [cash|zelle|venmo|card]` (recorded as verified), `BALANCE <number>`, `DUES`, `BLOCK <number>`, `UNBLOCK <number>`.

## Orders from the iPhone backup (Mac)

For a kitchen that isn't on the bot yet (or as a fallback), `preppr-orders` reads the day's orders straight from WhatsApp Business on the owner's iPhone, using the backup Finder makes on their Mac. The owner backs up the phone after cutoff and double-clicks **Get today's orders** on the Desktop; the day's CSV opens.

- **One file, nothing to install:** compiled with `bun build --compile` for Apple silicon and Intel (`pnpm build:mac`). `deploy/mac/install.sh` installs it with one `curl … | bash` line: no Homebrew, no admin password. It also saves the backup password in the macOS Keychain (typed into Apple's own hidden prompt) and adds the Desktop launcher.
- **Encrypted backups:** decrypted with `node:crypto` only (keybag, PBKDF2, RFC 3394 key unwrap, AES-256-CBC), into a private temp folder that is deleted afterwards. The backup itself is never changed.
- **Same order reading as the bot:** finds the day's menu (the owner's priced message seen in the most chats), reads each customer's messages with the rules parser first and the model second, and prices them from the menu in code. 1:1 chats and each group member count as separate customers, keyed by phone number. Members whose number WhatsApp hides (`@lid`) are listed by name and marked "check".
- **Output** in `~/Desktop/Orders`: `Orders YYYY-MM-DD.csv` (one row per phone, a column per dish, total, status ok / check / cancelled, reasons, messages) and `All orders.csv`, where a re-run replaces that day's rows.
- **`--check`:** a read-only probe for the first visit. It prints only counts (backup date, encryption, WhatsApp domains, database layout, messages per day), never text, names or numbers.

The model key goes in `~/.preppr/config.env`. Owner steps, hosting and troubleshooting are in [docs/backup-orders.md](docs/backup-orders.md). Tested on a synthetic backup only; the WhatsApp domain and table layout still need confirming with `--check` on a real one.

There is also an agent-run version of the same steps as a Codex skill: [deploy/codex/whatsapp-orders/SKILL.md](deploy/codex/whatsapp-orders/SKILL.md).

## Develop

```sh
pnpm install
pnpm test            # flows + unit tests (in-memory Postgres, fake WhatsApp, fake parser)
pnpm simulate        # prints a full simulated day; uses a real model if one is configured
pnpm test:parser     # ~30 realistic messages against the configured model
pnpm dev             # local server; without DATABASE_URL it uses in-memory PGlite
pnpm orders:from-export <file.txt|folder>   # orders from WhatsApp "Export chat" files
pnpm orders:from-backup --backup <dir> --no-open   # orders from an iPhone backup (dev run of preppr-orders)
pnpm build:mac       # dist/preppr-orders-arm64 and -x64 (Bun is a dev dependency)
```

Copy `.env.example` to `.env` and fill it in. The server, `simulate` and `test:parser` read `.env` automatically; variables set in the shell win.

### Trying a free model instead of Claude

The parser model is picked by `LLM_PROVIDER` (`src/modules/kitchen/llm/index.ts`). Any OpenAI-compatible API works, which is enough to test the whole flow for free:

```sh
# OpenRouter: key from openrouter.ai/keys; pick a model ending in ":free" at openrouter.ai/models?max_price=0
LLM_PROVIDER=openrouter LLM_API_KEY=sk-or-... LLM_MODEL=<model-id>:free pnpm simulate

# Hugging Face: token from huggingface.co/settings/tokens (with "Inference Providers" permission)
LLM_PROVIDER=huggingface LLM_API_KEY=hf_... LLM_MODEL=<org/model> pnpm simulate
```

Free tiers are rate-limited (OpenRouter: about 20 requests/minute and a small daily cap unless the account has credits; Hugging Face: small monthly credits). The adapter retries 429s with backoff. Free models are weaker at Hinglish and edits and may log prompts, so use test data only, and run `pnpm test:parser` before trusting one with real orders.

To receive real webhooks locally: `cloudflared tunnel --url http://localhost:8080`, then put `https://<tunnel>/webhook` in the Meta webhook config.

Schema changes: edit `src/core/db/schema.ts` (messaging tables) or `src/modules/kitchen/schema.ts` (kitchen tables), run `pnpm db:generate`, commit the new file in `drizzle/`. Migrations run automatically at startup (or `pnpm db:migrate`).

### Seeding customers

Import the owner's existing customers so they skip the sign-up questions. Easiest is the owner's phone contacts:

- **iPhone:** Contacts app → Lists → select all (or a "Tiffin" list) → Export → `.vcf`.
- **Android / Google Contacts:** contacts.google.com → Export → vCard.

```sh
DATABASE_URL=... pnpm import:customers contacts.vcf --dry-run
DATABASE_URL=... pnpm import:customers contacts.vcf
```

Every number on a card is imported under the card's name. Importing contacts who never order is harmless; it only matters if they message the bot.

Past chats from the owner's own number (WhatsApp → Export chat → Without media) can be read too, e.g. to collect real messages for `test/fixtures/orders.json`:

```sh
pnpm import:chat-export ./exports --fixtures draft-cases.json   # anonymized customer messages to label
```

Or use a CSV with areas and delivery notes:

```sh
AREAS="Journal Square,Newport,Heights" DATABASE_URL=... pnpm import:customers customers.csv
```

CSV header: `phone,name,area,address_note` (optional extra column `notes`). Phones are normalized to E.164 (US default). Areas must match `AREAS` (case-insensitive); unknown areas are reported and left empty. Blank cells never overwrite existing values, so re-importing is safe.

## Docs

- [docs/deploy-new-business.md](docs/deploy-new-business.md): **deploying your own copy for a business? Follow this.**
- [docs/coexistence-setup.md](docs/coexistence-setup.md): **start here.** The bot on the owner's existing number: how it behaves, the menu template, onboarding day, smoke test.
- [docs/backup-orders.md](docs/backup-orders.md): the Mac tool for orders from the iPhone backup: owner steps, hosting the binaries, `--check`, troubleshooting.
- [docs/pilot-cloudflare.md](docs/pilot-cloudflare.md): pilot deploy on one machine (laptop or VPS) with Docker, a Cloudflare tunnel and a Cloudflare cron Worker.
- [docs/deployment-plan.md](docs/deployment-plan.md): deploying one kitchen, then many; productizing (multi-tenant, Embedded Signup, billing).
- [docs/meta-setup.md](docs/meta-setup.md): Meta business portfolio, verification, app, webhook and permanent token (the parts coexistence still needs). Start business verification early; it takes days.
- [docs/owner-setup.md](docs/owner-setup.md): for the owner: commands from the personal number, adding regulars, the daily menu push, `CHATS`.
- [docs/monitoring.md](docs/monitoring.md): Sentry and UptimeRobot setup, what each alert means, runbook.
- [docs/google-sheet-setup.md](docs/google-sheet-setup.md): Google Sheet export of orders, customers and payments.
- [docs/production-readiness.md](docs/production-readiness.md): what's left before launch, reliability work, parsing cost options.
- [docs/system-design.md](docs/system-design.md): architecture and flow diagrams, running on a laptop.

## Deploy (Cloud Run + Cloud Scheduler)

```sh
gcloud run deploy preppr --source . --region us-east4 \
  --no-cpu-throttling --min-instances 1 --max-instances 2 \
  --set-env-vars TZ=America/New_York,AREAS="Journal Square,Newport,Heights",... \
  --set-secrets WA_TOKEN=wa-token:latest,WA_APP_SECRET=wa-app-secret:latest,ANTHROPIC_API_KEY=anthropic-key:latest,DATABASE_URL=database-url:latest,JOB_SECRET=job-secret:latest,SENTRY_DSN=sentry-dsn:latest,GOOGLE_SERVICE_ACCOUNT_JSON=sheets-key:latest
```

`--no-cpu-throttling` is required. The webhook returns 200 immediately and keeps working afterwards; with default throttling Cloud Run starves that work of CPU. `--min-instances 1` avoids cold starts.

Cutoff job: the cutoff time can differ per menu, so call the job every 5 minutes through the morning. It is idempotent.

```sh
gcloud scheduler jobs create http preppr-cutoff --location us-east4 \
  --schedule "*/5 9-14 * * *" --time-zone America/New_York \
  --uri https://<service>/jobs/cutoff --http-method POST \
  --headers X-Job-Secret=<JOB_SECRET>
```

If the owner hasn't messaged the bot in 24 h (normally the morning `MENU` covers this), the summary can't be sent for free. The job keeps it pending and delivers it on a later run after the owner messages the bot, or the owner can send `SUMMARY` at any time.

## Design notes

- **Durable inbox:** the webhook saves each inbound message to the `inbox` table before returning 200 (a failed save returns 500 so Meta redelivers). A worker in the same process handles it, retrying twice (5 s, 30 s) before giving up with an apology. A crash loses nothing: unfinished rows are picked up again when their 2-minute lease expires.
- **Idempotency:** the inbox is unique on `wamid`, so a duplicate delivery stops there.
- **Per-customer ordering:** the worker claims at most one message per phone at a time, oldest first, so two quick messages from one person can't race. No transaction is held during the model call.
- **Outbox:** every reply is queued in `outbox` and sent by the worker with retries (2 s → 3 min backoff, 6 attempts; Graph 4xx errors fail at once). Keys are `<inbound wamid>:<n>`, so a retried handler can't send a reply twice. A recipient's messages always go out in order.
- **Rate limit:** more than 20 messages from one customer in 10 minutes are recorded and ignored (`intent = rate_limited`).
- **Code first, model second:** `src/modules/kitchen/llm/rules.ts` reads simple messages ("hi", "2 dal, 3 roti", "thanks", "cancel") without a model call. It's strict: anything with a note, an edit, an unknown word or an ambiguous alias goes to the model. Logs show `source: rules|model`. If the model is down, those simple orders keep working; other messages are retried for about 35 s and then forwarded to the owner, and the customer is told a person will reply.
- **Money:** the model only returns item ids and quantities. Prices and totals are computed in code from the menu (`src/modules/kitchen/domain/order.ts`).
- **Clarify once, then hand off:** low confidence or unmatched items get one clarifying question. If the reply is still unclear, the owner gets a handoff and the bot pauses for that customer for 4 h (or until `RESUME`).
- **Stale buttons:** Confirm button ids carry the order version, so an old summary can't confirm a newer edit.
- Every message (in and out) is stored in `messages` with the bot's intent label, for debugging and building eval sets.

## Layout

```
src/index.ts                 entry: config, modules, DB, server (src/modules/index.ts: module list)
src/core/app.ts              routes: /webhook, /healthz, /readyz, /health + each module's routes
src/core/module.ts           Module contract and registry helpers (docs/modules.md)
src/core/inbound/router.ts     dedupe, rate limit, route to the module that claims the phone (else the fallback)
src/modules/kitchen/index.ts  kitchen module: owner vs customer, /admin, /order, /jobs/cutoff, timed jobs
src/modules/kitchen/flows/customerInbound.ts  takeover, unknown senders, onboarding, then ordering
src/core/inbound/coexistence.ts  owner's app messages (modules' onEcho: kitchen pauses the bot), history and contact sync
src/modules/kitchen/jobs/menuPush.ts    daily menu to opted-in customers (in-window text or utility template)
src/modules/kitchen/flows/owner.ts      owner commands, menu publish
src/modules/kitchen/flows/customer.ts   ordering, edits, cancel, questions, confirm buttons
src/modules/kitchen/flows/onboarding.ts name → area → address note
src/modules/kitchen/flows/handoff.ts    owner notification + bot pause
src/modules/kitchen/admin/*             chat viewer: CHATS link (auth.ts), conversation list + transcripts
src/modules/kitchen/flows/payments.ts   reported payments, verify/reject, PAID/BALANCE/DUES/BLOCK
src/modules/kitchen/domain/ledger.ts    balances (confirmed orders − verified payments)
src/core/jobs/worker.ts      inbox/outbox worker (src/core/jobs/queue.ts: claiming)
src/core/jobs/watchdog.ts    alerts: stuck queue, send failures, app idle; then each module's checks
src/modules/kitchen/jobs/kitchenWatchdog.ts  no menu, late summary, no inbound, unverified payments
src/modules/kitchen/jobs/sheetSync.ts   DB → Google Sheet (src/modules/kitchen/sheets/client.ts: REST + service account)
src/modules/kitchen/jobs/cutoff.ts      close menus, send summary once
src/modules/kitchen/domain/*            menu/order/summary formatting and math, CSV import
src/modules/kitchen/domain/exportOrders.ts  orders from chat messages (exports, iPhone backup): menu detection, per-customer reading, CSVs
src/backup/*            iPhone backup reader for preppr-orders: plist, crypto, sqlite adapter, WhatsApp DB, run
src/core/signup/routes.ts    Embedded Signup page for coexistence onboarding
scripts/backup-orders.ts  preppr-orders entry point
deploy/mac/install.sh   one-line Mac installer for preppr-orders
src/modules/kitchen/llm/anthropic.ts    Claude prompts (structured outputs)
src/core/wa/*                Graph API client, signature check, guarded send
src/modules/shopify/*        Shopify new-order alerts module
```

## Status

Working MVP: tested end to end on Meta's test number, not yet in production. Coexistence (bot on the owner's existing number) is the plan for the first kitchen and what's being implemented now: built and tested with fakes, not yet tried on a real coexistence number. The onboarding route (Tech Provider with our own Embedded Signup page, or a BSP) is still to choose.

Recent work:
- `preppr-orders` (Mac, iPhone backup → orders CSV): built, tested on a synthetic plain and encrypted backup, binary run end to end with a stand-in model. Not yet run on the owner's real backup; binaries still need a public host (`PREPPR_BASE_URL` in `deploy/mac/install.sh`).
- Chat exports and the iPhone backup now share one order pipeline (`OrderInput` → `extractFromInputs` in `src/modules/kitchen/domain/exportOrders.ts`).
- Embedded Signup for coexistence onboarding: routes and config (`META_APP_ID`, `ES_CONFIG_ID`) written, not yet wired into the app. What's left before launch is tracked in [docs/production-readiness.md](docs/production-readiness.md).

## License

[MIT](LICENSE)
