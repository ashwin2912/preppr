# Preppr

WhatsApp ordering bot for small home kitchens (tiffin services). Customers order in plain chat on the kitchen's existing WhatsApp Business number, connected to the Cloud API through coexistence (the owner keeps the Business app); the owner runs the day with WhatsApp commands from a personal number; at cutoff the kitchen gets totals and a delivery list. Built as a shared messaging core plus modules (kitchen, Shopify alerts, `ops` = team and shifts, `brain` = outside service that answers customers) turned on by settings (`docs/modules.md`). Runs one business from its env, or several in one process from a control database (`docs/multi-business.md`). README.md has the product overview; docs/ has setup guides and the deployment plan.

## Commands

```sh
pnpm install
pnpm test            # vitest: flows, payments, reliability, sheet, alerts, admin, rules parser (PGlite, fake WhatsApp, fake parser)
pnpm typecheck       # tsc --noEmit (includes test/)
pnpm build           # tsup → dist/index.js
pnpm simulate        # full fake day printed to stdout; uses a real model if LLM env is set
pnpm test:parser     # real-model eval on test/fixtures/orders.json (costs money; needs a working LLM in .env)
pnpm test:owner      # real-model eval of owner chat on test/fixtures/owner-messages.json (same)
pnpm dev             # local server; no DATABASE_URL = in-memory PGlite (data lost on restart)
pnpm db:generate     # after editing a schema file (src/core/db/schema.ts, src/modules/kitchen/schema.ts); commit the new drizzle/ files
pnpm db:generate:control  # after editing src/host/schema.ts; commit drizzle-control/
pnpm biz list|add|show|set|secret|activate|pause|check|run  # businesses of a multi-business host (docs/multi-business.md)
pnpm local up|say|biz|db|logs|down  # several businesses on this Mac in Docker, nothing sent (docs/local.md)
pnpm import:customers <contacts.vcf|customers.csv> [--dry-run]
pnpm import:chat-export <file.txt|folder> [--fixtures out.json]
pnpm orders:from-backup [--check] [--backup dir] [--date d] [--no-open]  # orders from an iPhone backup (dev run)
pnpm build:mac       # bun --compile → dist/preppr-orders-{arm64,x64} (single-file Mac tool, ad-hoc signed)
pnpm wa:sync [--from-db|file.json]  # coexistence history/contacts: meta = request from Meta (24 h); --from-db = replay raw_webhooks; file = 360dialog Hub download
pnpm wa:webhook:set  # d360: set webhook URL + X-Preppr-Secret header, poll until applied
pnpm wa:templates:sync  # create daily_order_open (utility) if missing, print status
pnpm wa:check        # key, webhook, template, DB, last inbound: PASS/FAIL/N/A
pnpm wa:signup:env --file .env.assistant [phone_number_id]  # after Embedded Signup: ids + sealed token → env file (token not printed)
pnpm wa:signup:status [ref]  # Embedded Signup attempts step by step (page + server), Meta account_update events, finished signups
```

Before committing: `pnpm typecheck && pnpm test && pnpm build`. The default `.env` LLM may be a retired free model; for `simulate` without a model run `LLM_PROVIDER=anthropic ANTHROPIC_API_KEY= pnpm simulate`.

## Architecture (where things live)

Layout: `src/core/` is the shared messaging system; `src/modules/kitchen/` and `src/modules/shopify/` are business modules; `src/index.ts` (entry) and `src/modules/index.ts` (`ALL_MODULES`, claim order, `loadConfig(env)`) are the only files that know every module. Core never imports a module and modules never import each other (`test/boundaries.test.ts`). Contract, adding a module, checklist: `docs/modules.md`.

- `src/host/`: several businesses in one process, on with `CONTROL_DATABASE_URL`. `registry.ts` (control DB: `businesses`, settings by env name, sealed secrets), `settings.ts` (allowed keys, what the host shares), `host.ts` (one `createApp` + database + worker per business, 30 s sync, routing by hostname, shared webhook), `webhook.ts` (split a delivery by `phone_number_id`). Nothing in core or modules imports it.
- `src/modules/brain/`: customer messages → `brain_events` → its own worker lane (`lane.ts`) → the brain (`client.ts`, signed HTTP or chat completions); `POST /v1/messages` for late replies (`routes.ts`). Contract: `docs/brain-contract.md`. The kitchen passes it unanswerable questions through `ctx.passOn`.
- `src/core/module.ts`: the `Module` type (config, staffPhones, owners, rateLimitExempt, claims, handle, fallback, routes, periodic, watchdog, templates, onEcho, inboundFailed) and registry helpers (`moduleFor`, `ownerPhones`, `moduleStaff`). Enabled modules are `cfg.modules`.
- `src/core/config.ts`: core settings (WhatsApp, DB, Sentry, `PUBLIC_URL`, `ADMIN_SECRET`, `JOB_SECRET`, operators, `BOT_MODE`, `TZ`, `MENU_TEMPLATE_LANG`) + `loadConfig(env, modules)`, which merges each module's slice. Kitchen is on with `OWNER_NUMBERS` + `AREAS` (`modules/kitchen/config.ts`), Shopify with its four settings (`modules/shopify/config.ts`); `MODULES=` forces the list; no module on = startup error. `src/core/ctx.ts`: core `Ctx` (no `llm`/`sheets`); each module's `ctx.ts` adds its own settings/services and casts at the hook boundary.
- `src/core/app.ts`: Hono routes `/webhook` + `/webhooks/whatsapp` (verify per provider, store raw body, 200), `/healthz`, `/readyz`, `/health`, the public pages, then each module's `routes()` (kitchen: `/admin/*`, `/order`, `/jobs/cutoff` + `/internal/cutoff` (Bearer); shopify: `/webhooks/shopify`). Creates the worker.
- `src/modules/kitchen/index.ts`: the kitchen `Module`. Claims owners (`handleOwner`); fallback for everyone else (`flows/customerInbound.ts`: owner-only, blocked, takeover, unknown senders, onboarding, ordering, then `pingHeld`); echo pause; parser-down `inboundFailed`; menu nudge + Sheet sync jobs; `jobs/kitchenWatchdog.ts`; `daily_order_open` template (`templates.ts`). Tables in `modules/kitchen/schema.ts`.
- `src/core/wa/provider/`: `WA_PROVIDER=meta|d360` (docs/360dialog.md). `createProvider(cfg)` (send, read, key/webhook/template ops for `pnpm wa:*`), `verifyInbound` (Meta HMAC, or 360dialog `X-Preppr-Secret`). Error mapping in `src/core/wa/errors.ts`.
- Inbound: webhook → `raw_webhooks` (body as received, deduped) → worker → `src/core/wa/normalize.ts` (`normalizeInbound`, detects Meta `entry/changes` vs 360dialog `{id,event,data}` by shape) → `applyEvents` in `src/core/inbound/router.ts` (inbox, statuses, echoes, history, contacts, history_declined, unknown = kept + alerted). Tests: `h.post` also runs this step (`worker.ingest()`); `h.postRaw` doesn't. Fixtures: `test/fixtures/webhooks/`.
- `src/core/inbound/router.ts`: `storeWebhook` / `processWebhook` / `applyEvents` and `handleInbound` (worker side: messages row, rate limit unless a module exempts the sender, then the module that `takes` the message, else the first that `claims` the phone, else the fallback module, else tag `unclaimed` with no reply). `src/core/inbound/state.ts`: `conversation_state`, `tagIntent`.
- Rollout: `BOT_MODE=shadow|assist|live` and the owner's `BOT OFF`/`BOT ON` (kv `bot:off`) are enforced in one place, `enqueue` in `src/core/wa/send.ts` (`replyAllowed`): blocked customer sends are stored with outbox status `suppressed` (REVIEW, viewer). In assist, handlers mark safe sends with `ctx.assist` (confident order summary, confirm/change flow). Operators and every module's `staffPhones` are always allowed (`isStaff`). `src/modules/kitchen/flows/review.ts`: BOT, REVIEW, held-reply ping, summary banner.
- `src/core/jobs/worker.ts` + `queue.ts`: in-process worker draining `raw_webhooks` (in order), `inbox` and `outbox`. Claims one row per phone/recipient under a short advisory lock; leases (2 min) recover from crashes. Also runs periodic tasks from the start loop only: core watchdog 60 s, plus each module's `periodic()` (kitchen: menu nudge 60 s, sheet sync 30 s).
- `src/core/wa/send.ts`: `send()` is the only way to send free-form messages. Checks the 24 h window, then inserts into `outbox` with an idempotency key `<ctx.out.prefix>:<n>` (or an explicit key). `sendTemplate()` is the only path outside the window (approved templates). Never call `wa.send` directly from flows.
- Coexistence (`WA_COEXISTENCE=1`, `docs/coexistence-setup.md`), the target setup; the separate-bot-number mode (flag off) still works but isn't planned: bot shares the owner's WhatsApp Business app number. `src/core/inbound/coexistence.ts` handles webhook fields `smb_message_echoes` (stored, then each module's `onEcho`: the kitchen pauses the bot for that customer), `history`, `smb_app_state_sync` (→ `wa_contacts`); `enqueuePayload` only routes field `messages`. Unknown numbers get no reply unless they ask to order (`UNKNOWN_SENDERS`). `src/modules/kitchen/jobs/menuPush.ts` replaces broadcast lists: menu text in-window, utility template outside it, opted-in customers only (`customers.menu_opt_in`).
- `src/modules/kitchen/flows/customer.ts`: ordering. Parse order: `ruleInterpret` (`src/modules/kitchen/llm/rules.ts`, strict code parser) first, model only when it returns null. Model failure throws `ParserUnavailable` → worker retries → owner gets the message.
- `src/modules/kitchen/flows/owner.ts`: owner commands (MENU, SUMMARY, ORDERS, CLOSE, OPEN, RESUME, BOT OFF/ON, REVIEW, PAID, VERIFY, PENDING, BALANCE, DUES, BLOCK, ADD, NAME, AREA, NOTE, CHATS, OPTIN, OPTOUT) and shared contact cards.
- `src/modules/kitchen/flows/ownerChat.ts`: owner's plain chat for dishes and menus ("today dal, roti", "same as yesterday but no rice", "dal 16oz is 11", "cutoff 11"). Command words first, then `ruleOwner` (`src/modules/kitchen/domain/ownerRules.ts`, strict), then `llm.interpretOwner` (dish numbers + size labels only; resolved in code, prices checked against her text). Every change goes through a Save/Publish preview. Working draft: kv `owner_ctx:<phone>`. `src/modules/kitchen/jobs/menuNudge.ts`: morning "what's on today?" to owners, in-window only. Eval: `pnpm test:owner`.
- `src/modules/kitchen/flows/catalog.ts` + `src/modules/kitchen/domain/products.ts`: product list and menu-from-products commands. Product text: strict `parseProductLine` first, `llm.parseProducts` only when it returns null; model prices must appear in the owner's text (`cleanParsedProducts`); nothing saved before the owner taps Save (drafts in kv). Catalog menus store one `MenuItem` per product+size (`product_id`, `size`). `src/modules/kitchen/flows/menuDraft.ts`: draft + Publish/Edit preview shared with free-text MENU (used when the product list is empty).
- `src/modules/kitchen/flows/payments.ts`, `src/modules/kitchen/domain/ledger.ts`: balance = confirmed orders − verified payments.
- `src/modules/kitchen/flows/onboarding.ts`: only for unknown numbers (`needsOnboarding = !customer`).
- `src/core/jobs/watchdog.ts`: `runWatchdog` (queue_backlog, send_failures, app_idle → `notifyOps` = Sentry + WhatsApp to `OPERATOR_NUMBERS`; then each module's `watchdog` hook, kitchen: summary_late, summary_undelivered, no_menu, no_inbound, payments_unverified), `healthReport` for `/health`. `src/modules/kitchen/jobs/cutoff.ts`, `sheetSync.ts`; `src/core/ops/checks.ts` (`wa:check`); `src/modules/kitchen/sheets/client.ts` (Sheets REST + service-account JWT, no SDK).
- `src/backup/*` + `scripts/backup-orders.ts`: Mac tool `preppr-orders` (docs/backup-orders.md). Reads WhatsApp Business chats from the owner's iPhone backup (decrypts with node:crypto, bplist parser, `sqlite.ts` = bun:sqlite or node:sqlite), feeds `src/modules/kitchen/domain/exportOrders.ts` (`OrderInput` → `extractFromInputs`, shared with chat exports), writes CSVs. Keep it free of db/flows imports (it may import kitchen `domain/` and core `lib/`) so the Bun binary stays small. Installer: `deploy/mac/install.sh`.
- `src/core/web/`: `html.ts` (`page`, `esc`), `auth.ts` (HMAC viewer/signup tokens), `http.ts` (shared POST checks), used by core pages and modules.
- `src/modules/kitchen/admin/*`: read-only chat viewer behind an HMAC link from the CHATS command; `src/modules/kitchen/admin/kitchen.ts` = owner's kitchen page at `/admin/kitchen` (dishes CRUD, publish a menu from ticked sizes + cutoff, broadcast to copy, orders by route), link from the APP command (30-day token, same cookie). Tabs: Today (menu first, then broadcast, sales, what-to-make, orders by route from `dayOrders`), Dishes, Routes, and Customers (route picker, devices, .vcf/.csv import). Forms POST; Lax cookie + Sec-Fetch-Site/Origin check.
- `src/modules/kitchen/flows/orderPage.ts` + `src/modules/kitchen/domain/orderPage.ts`: customer order page `/order` (docs/order-page.md). One shared link; first order sets a random device cookie (`customer_devices`, sha256 only), later visits prefilled; a known number on a new browser sees masked details, its order is flagged and can't replace an existing one. Orders go into `orders` (`source = 'page'`), priced with `priceLines`; owner pinged per change via `send()`. `src/modules/kitchen/flows/dayOrders.ts`: owner views (kitchen page, `/how /what /orders /routes`) over `orders`. `src/modules/kitchen/flows/publicMenu.ts`: `orderableMenu` / `publicMenu` for the page; `src/modules/kitchen/domain/prep.ts`: `prepTotals` adds up unit sizes (oz/ml/g). `ORDER_CHANNEL=page` puts the `/order` link in broadcasts. Shared POST checks in `src/core/web/http.ts`, in-memory limits in `src/core/lib/rateLimit.ts`. Kitchen-page menu saves after orders keep item ids (`keepItemIds`) and refuse dropping/repricing ordered dishes.
- `src/modules/kitchen/domain/routes.ts` + `src/modules/kitchen/flows/routes.ts`: delivery routes (kv `routes`: name + zips + towns; falls back to `AREAS`). A customer's route is `customers.area`. With zips/towns set, onboarding asks the full address and `routeFor` picks the route (zip first, then town; unsure = no route); else the area picker. `routedCfg` gives summary/ORDERS/AREA the saved names. Kitchen page Routes tab + per-order route picker; `/routes`, `/route <name>` (driver list), `/route <number> <name>`. Test-day guide: `docs/kitchen-test-day.md`.
- `src/core/signup/home.ts`: public home page `/` (Meta's Website platform URL); `/signup` without `?t=` shows an explanation page. `src/core/signup/privacy.ts`: `/privacy`, `/data-deletion`, `staticPageHeaders`.
- `src/core/signup/routes.ts`: Embedded Signup (Tech Provider, docs/tech-provider.md). Kitchen page card → signed `/signup` link (own CSP for Meta's SDK) → `/signup/event` (the page's step reports; trail in `src/core/signup/trail.ts`, kv `signup_step:*`, `meta_signup:*` from webhook `account_update`, watchdog `signup_incomplete`) → `/signup/complete` (code exchange with `ES_APP_SECRET`, `subscribed_apps`, kv `signup:<id>` with the token sealed by `src/core/lib/sealed.ts`). Webhook HMAC accepts `WA_APP_SECRET` or `ES_APP_SECRET`. `pnpm wa:signup:env` writes the ids + token into an env file.
- `src/modules/shopify/`: new-order alerts for one Shopify store's staff (docs/shopify-alerts.md), off unless `SHOPIFY_*`/`STORE_*` are set. `POST /webhooks/shopify` (Shopify HMAC, store domain) → `alertOrder` → `send()`, else the `store_new_order` template. The shopify `Module` claims `STORE_NUMBERS` (after the kitchen claims owners) → `handleStore` (STOP/START). Never store or log the order body. A store-only deployment (no `OWNER_NUMBERS`) boots with no kitchen routes or jobs (`test/storeOnly.test.ts`).
- `src/modules/team/`: team chat → business brain (docs/team-brain.md), on with `TEAM_BRAIN_URL` + `TEAM_BRAIN_SECRET`. First in `ALL_MODULES` (claims no one; strict `takes` for `/remember /decision /summary /ask /help` and owners' `GROUP …`). Core hook `observe` copies every staff one-to-one message to `team_events`; `lane.ts` delivers them in order per chat through `BusinessBrain` (`brain.ts`, swappable by `TEAM_BRAIN_KIND`). Groups (`TEAM_GROUPS=1`, never with coexistence): core `src/core/wa/groups.ts` keys a group as `group:<id>` in inbox/messages/outbox (own 24 h window, `recipient_type: "group"` in `toGraphPayload`); `normalize.ts` emits `group_message` / `group_update`; group messages reach only `handleGroup` hooks, never `takes`/`claims`/`handle`; `team_groups` from `group_lifecycle_update`.
- `src/modules/ops/`: team and shifts (docs/ops.md), on with `OPS_OWNER_NUMBERS`. Roles in `team_members` (owners in env); `flows/router.ts` (`takesMessage`, commands, buttons), `flows/shifts.ts` (draft in kv → Send → offer, accept, decline, cover, cancel), `flows/team.ts`, `flows/notify.ts` (text in-window, else `shift_*` templates via core `sendOrTemplate`, else the manager is told), `jobs/reminders.ts`, strict `domain/parseShift.ts` (no model), append-only `ops_events`. Nothing is sent to a person before their first message.
- Schema: `src/modules/ops/schema.ts` (team_members, shifts, ops_events), `src/core/db/schema.ts` (messages, raw_webhooks, inbox, outbox, wa_statuses, wa_contacts, kv, conversation_state) and `src/modules/kitchen/schema.ts` (customers, payments, menus, products, orders, customer_devices); `src/modules/brain/schema.ts` (brain_events); `drizzle.config.ts` lists them all. The control database has its own schema (`src/host/schema.ts`) and migrations (`drizzle-control/`). Migrations in `drizzle/` run at startup.

## Rules that matter

- **Money is computed in code**, never by the model: the model returns item ids and quantities only (`priceLines`, `orderTotal` in `src/modules/kitchen/domain/order.ts`).
- **The rules parser must stay strict**: any doubt returns null so the model decides. `test/rules.test.ts` checks it never contradicts a fixture it answers; keep that passing when adding patterns.
- **All time comes from `ctx.now()` / `deps.now()`** (tests use a fake clock). Don't use `new Date()` in flows or jobs, except the worker's periodic scheduling.
- **Outbound sends are queued**; tests must `await h.drain()` before checking `h.wa.sent`.
- **Handlers can run more than once** (retries, crash recovery): keep writes idempotent (upserts, unique keys, `onConflictDoNothing`), and send via `send()` so idempotency keys dedupe replies.
- **Customer-supplied text is untrusted**: HTML-escape with `esc` (`src/core/web/html.ts`), write RAW to Sheets, never put message bodies into Sentry (`src/core/lib/sentry.ts` drops body/raw/text).
- **The 24 h customer-service window** is enforced in `send()`. The templates are the coexistence menu push (`daily_order_open`) and the Shopify staff alert (`store_new_order`), both utility. Meta blocks marketing templates to US numbers, so never put dishes, prices or promotions in a template.
- Schema changes: edit the core or module schema file, `pnpm db:generate`, commit the SQL and `drizzle/meta`. Don't hand-edit applied migrations.
- Tests use the `harness()` in `test/helpers.ts` (PGlite, `DryRunWaClient`, `FakeLlm`, fake clock, worker concurrency 1; `modules: [...]` for a module subset). Use `vi.mock` for failure injection, as in `test/reliability.test.ts`.
- Several businesses share one process: no mutable module-level state, no `process.env` reads in core or modules (use `cfg`).
- Keep the boundaries: kitchen-only code goes in `src/modules/kitchen/`, never in core; core reaches modules only through the `Module` hooks.
- Match the surrounding style: small modules, plain functions, short doc comments on exported functions, no classes except clients.

## Docs

- `docs/deploy-new-business.md`: one business on its own service, start to finish, for someone new (`deploy/business.env.example`). `docs/start-here.md`: what the system is, shared vs separate services.
- `docs/modules.md`: core + modules: the contract, routing, config, adding a module.
- `docs/multi-business.md`: several businesses on one service: setup, adding one, health, limits. `docs/brain-contract.md`: the HTTP contract for a brain.
- `docs/ops.md`: team and shifts: commands, rules, going live, and the plan for inventory, the brain and custom trackers.
- `docs/shopify-deploy.md`: runbook for a store-only copy (own Railway service, DB, number; `deploy/store.env.example`).
- `docs/README.md`: start here: what's running for the kitchen now, where data lives, backlog.
- `docs/360dialog.md`: verified 360dialog endpoints, envelopes, sandbox limits, differences from Meta.
- `docs/deploy.md`: step-by-step go-live (prod compose, tunnel, Neon, wa:* scripts, cron, smoke test). `docs/runbook.md`: BOT OFF, webhook stopped, key rotated, history missing, restore, shadow → live.
- `docs/backup-orders.md`: Mac tool for orders from the iPhone backup: owner steps, hosting, `--check`, troubleshooting.
- `docs/pilot-cloudflare.md`: pilot on one machine (laptop now, VPS later): `deploy/pilot/` has the Compose file (app + cloudflared) and the cutoff cron Worker.
- `docs/deployment-plan.md`: how to deploy one kitchen, and how to productize for many.
- `docs/production-readiness.md`: launch checklist and status.
- `docs/owner-assistant.md`: owner chat, commands, kitchen page, deployment and smoke test. `docs/kitchen-test-day.md`: test day with staff on the test number. `docs/order-page.md`: the `/order` page (built, off).
- `docs/tech-provider.md`: becoming a Meta Tech Provider (verification, App Review, Embedded Signup), with instructions for a browser-driving session.
- `docs/coexistence-setup.md`: bot on the owner's existing number (current plan for the first kitchen): behavior, menu template, onboarding, smoke test.
- `docs/meta-setup.md`, `docs/google-sheet-setup.md`, `docs/monitoring.md` (alerts + runbook), `docs/owner-setup.md` (for the kitchen owner).
- `docs/system-design.md`: original architecture and laptop setup (historical; superseded by the inbox/outbox design in README "Design notes").

## Status (2026-11-14)

**Running now** (moved back to Railway Hobby 2026-12-21, `main` deployed, Render suspended; `.env.railway`, `BOT_MODE=shadow`, `WA_COEXISTENCE=1`; handoff: `docs/tech-provider.md` "Railway + coexistence test". Before that: redeployed 2026-11-29, Railway `preppr.vybd.ai`, Neon `vybd`/`production` (`weathered-grass-18825116`, direct URL), Groq model): the full chat bot on Meta's test number. `OWNER_ONLY=0`, `ORDER_CHANNEL=bot`, `BOT_MODE=live`. Customers (≤5 verified test numbers) order in chat; onboarding asks the full address and picks the delivery route. Owner: plain chat for dishes/menu, `/how /what /orders /routes /route`, `CLOSE`; kitchen page (`/app`) for orders by route, dishes, routes. No cutoff cron (owner sends CLOSE). Sheet sync off until `GOOGLE_SERVICE_ACCOUNT_JSON` + `SHEET_ID`. WhatsForm removed 2026-11-29 (code + `form_responses`, migration 0011). Details: `docs/README.md`. Variables: `.env.railway` → `sh scripts/railway-push-env.sh .env.railway` → `railway up --service preppr` (never `railway redeploy`).

**Built, not deployed** (tested with fakes only):
- Several businesses in one process, and the brain module (2026-12-19): also run once on a local Postgres with sends in dry run. No real brain or Meta delivery yet.
- Sheet sync, payments/ledger, watchdog alerts: built, not configured or exercised live.
- Coexistence on the owner's existing WhatsApp Business number (decided 2026-10-28; owner commands from a personal number). Not tried against a real coexistence number.
- 360dialog provider (2026-11-05): not run against the sandbox. Echo and template sync can't be tested there. History for direct clients likely comes from the Hub (`pnpm wa:sync <file>`).
- `/order` page (2026-11-12): behind `ORDER_CHANNEL=page`; not tried on a real phone (`docs/order-page.md`).
- Embedded Signup (2026-11-14): kitchen page card → `/signup`; needs the Tech Provider app (`docs/tech-provider.md`, Progress section).
- Shopify new-order alerts (2026-12-03): not tried with a real store (`docs/shopify-alerts.md`).
- Pilot-on-a-laptop files (`deploy/pilot/`: Compose + cloudflared + cutoff cron Worker): config-checked, never run; Railway is used instead.

**Next:**
1. Tech Provider (in progress, tracker: `docs/tech-provider.md` "Where we are now"): business verification approved 2026-11-18, App Review draft waiting on API test calls + videos; moving to `preppr.vybd.ai`. Then webhooks on the new app and a real signup with a test number.
2. Or BSP instead (360dialog, `docs/360dialog.md`).
3. Then: `daily_order_open` utility template, onboard the owner's number, `pnpm wa:sync` within 24 h, coexistence smoke test (`docs/coexistence-setup.md`).
4. Staging kitchen first if time allows (`docs/deploy.md` "Staging": our own number, `.env.staging`, own Neon branch).

## Open items

- Core + modules split done 2026-12-06 (branch `refactor/core-modules`, not deployed; `railway up` after review). Later: per-module sections on `/privacy` (the text is still one page in `core/signup/privacy.ts`).

- `preppr-orders` (iPhone backup tool) tested only on a synthetic backup; confirm domain, ChatStorage columns, `@lid` share and message types with `--check` on the owner's Mac. Binaries need a public host (`PREPPR_BASE_URL` in `deploy/mac/install.sh`).
- Parser not yet evaluated on real customer messages (collect with `pnpm import:chat-export --fixtures`, or from the coexistence history sync: `messages.source = 'history'`).
- Coexistence webhook payload shapes (`message_echoes`, `history`, `state_sync`) are from Meta/BSP docs, parsed loosely; check them against real payloads on onboarding day.
- The Sheet and Sentry integrations are tested only against fakes/mocks.
- `docs/deployment-plan.md` refers to a README "How to test" checklist that doesn't exist; the pilot smoke list is in `docs/pilot-cloudflare.md`.
- Voice-note/image download + transcription is backlog (docs/production-readiness.md).
- CI runs tests on PGlite only; a real-Postgres CI job is still to add.
- Migrations run at startup on every instance; for multi-instance deploys run `pnpm db:migrate` as a separate step (see deployment plan).
