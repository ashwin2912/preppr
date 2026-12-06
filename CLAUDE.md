# Preppr

WhatsApp ordering bot for small home kitchens (tiffin services). Customers order in plain chat on the kitchen's existing WhatsApp Business number, connected to the Cloud API through coexistence (the owner keeps the Business app); the owner runs the day with WhatsApp commands from a personal number; at cutoff the kitchen gets totals and a delivery list. Single kitchen per deployment today. README.md has the product overview; docs/ has setup guides and the deployment plan.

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
pnpm db:generate     # after editing src/db/schema.ts; commit the new drizzle/ files
pnpm import:customers <contacts.vcf|customers.csv> [--dry-run]
pnpm import:chat-export <file.txt|folder> [--fixtures out.json]
pnpm orders:from-backup [--check] [--backup dir] [--date d] [--no-open]  # orders from an iPhone backup (dev run)
pnpm build:mac       # bun --compile → dist/preppr-orders-{arm64,x64} (single-file Mac tool, ad-hoc signed)
pnpm wa:sync [--from-db|file.json]  # coexistence history/contacts: meta = request from Meta (24 h); --from-db = replay raw_webhooks; file = 360dialog Hub download
pnpm wa:webhook:set  # d360: set webhook URL + X-Preppr-Secret header, poll until applied
pnpm wa:templates:sync  # create daily_order_open (utility) if missing, print status
pnpm wa:check        # key, webhook, template, DB, last inbound: PASS/FAIL/N/A
pnpm wa:signup:env --file .env.assistant [phone_number_id]  # after Embedded Signup: ids + sealed token → env file (token not printed)
```

Before committing: `pnpm typecheck && pnpm test && pnpm build`. The default `.env` LLM may be a retired free model; for `simulate` without a model run `LLM_PROVIDER=anthropic ANTHROPIC_API_KEY= pnpm simulate`.

## Architecture (where things live)

- `src/app.ts`: Hono routes `/webhook` + `/webhooks/whatsapp` (verify per provider, store raw body, 200), `/jobs/cutoff` + `/internal/cutoff` (Bearer), `/healthz`, `/readyz`, `/health`, `/admin/*`. Creates the worker.
- `src/wa/provider/`: `WA_PROVIDER=meta|d360` (docs/360dialog.md). `createProvider(cfg)` (send, read, key/webhook/template ops for `pnpm wa:*`), `verifyInbound` (Meta HMAC, or 360dialog `X-Preppr-Secret`). Error mapping in `src/wa/errors.ts`.
- Inbound: webhook → `raw_webhooks` (body as received, deduped) → worker → `src/wa/normalize.ts` (`normalizeInbound`, detects Meta `entry/changes` vs 360dialog `{id,event,data}` by shape) → `applyEvents` in `src/flows/router.ts` (inbox, statuses, echoes, history, contacts, history_declined, unknown = kept + alerted). Tests: `h.post` also runs this step (`worker.ingest()`); `h.postRaw` doesn't. Fixtures: `test/fixtures/webhooks/`.
- `src/flows/router.ts`: `storeWebhook` / `processWebhook` / `applyEvents` and `handleInbound` (worker side: messages row, rate limit, route to owner / onboarding / customer).
- Rollout: `BOT_MODE=shadow|assist|live` and the owner's `BOT OFF`/`BOT ON` (kv `bot:off`) are enforced in one place, `enqueue` in `src/wa/send.ts` (`replyAllowed`): blocked customer sends are stored with outbox status `suppressed` (REVIEW, viewer). In assist, handlers mark safe sends with `ctx.assist` (confident order summary, confirm/change flow). Owner/operator numbers are always allowed. `src/flows/review.ts`: BOT, REVIEW, held-reply ping, summary banner.
- `src/jobs/worker.ts` + `queue.ts`: in-process worker draining `raw_webhooks` (in order), `inbox` and `outbox`. Claims one row per phone/recipient under a short advisory lock; leases (2 min) recover from crashes. Also runs periodic tasks (watchdog 60 s, menu nudge 60 s, sheet sync 30 s) from the start loop only.
- `src/wa/send.ts`: `send()` is the only way to send free-form messages. Checks the 24 h window, then inserts into `outbox` with an idempotency key `<ctx.out.prefix>:<n>` (or an explicit key). `sendTemplate()` is the only path outside the window (approved templates). Never call `wa.send` directly from flows.
- Coexistence (`WA_COEXISTENCE=1`, `docs/coexistence-setup.md`), the target setup; the separate-bot-number mode (flag off) still works but isn't planned: bot shares the owner's WhatsApp Business app number. `src/flows/coexistence.ts` handles webhook fields `smb_message_echoes` (owner typed in the app → pause bot for that customer), `history`, `smb_app_state_sync` (→ `wa_contacts`); `enqueuePayload` only routes field `messages`. Unknown numbers get no reply unless they ask to order (`UNKNOWN_SENDERS`). `src/jobs/menuPush.ts` replaces broadcast lists: menu text in-window, utility template outside it, opted-in customers only (`customers.menu_opt_in`).
- `src/flows/customer.ts`: ordering. Parse order: `ruleInterpret` (`src/llm/rules.ts`, strict code parser) first, model only when it returns null. Model failure throws `ParserUnavailable` → worker retries → owner gets the message.
- `src/flows/owner.ts`: owner commands (MENU, SUMMARY, ORDERS, CLOSE, OPEN, RESUME, BOT OFF/ON, REVIEW, PAID, VERIFY, PENDING, BALANCE, DUES, BLOCK, ADD, NAME, AREA, NOTE, CHATS, OPTIN, OPTOUT) and shared contact cards.
- `src/flows/ownerChat.ts`: owner's plain chat for dishes and menus ("today dal, roti", "same as yesterday but no rice", "dal 16oz is 11", "cutoff 11"). Command words first, then `ruleOwner` (`src/domain/ownerRules.ts`, strict), then `llm.interpretOwner` (dish numbers + size labels only; resolved in code, prices checked against her text). Every change goes through a Save/Publish preview. Working draft: kv `owner_ctx:<phone>`. `src/jobs/menuNudge.ts`: morning "what's on today?" to owners, in-window only. Eval: `pnpm test:owner`.
- `src/flows/catalog.ts` + `src/domain/products.ts`: product list and menu-from-products commands. Product text: strict `parseProductLine` first, `llm.parseProducts` only when it returns null; model prices must appear in the owner's text (`cleanParsedProducts`); nothing saved before the owner taps Save (drafts in kv). Catalog menus store one `MenuItem` per product+size (`product_id`, `size`). `src/flows/menuDraft.ts`: draft + Publish/Edit preview shared with free-text MENU (used when the product list is empty).
- `src/flows/payments.ts`, `src/domain/ledger.ts`: balance = confirmed orders − verified payments.
- `src/flows/onboarding.ts`: only for unknown numbers (`needsOnboarding = !customer`).
- `src/jobs/cutoff.ts`, `watchdog.ts` (also no_inbound, send_failures, app_idle → `notifyOps` = Sentry + WhatsApp to `OPERATOR_NUMBERS`; `healthReport` for `/health`), `sheetSync.ts`; `src/ops/checks.ts` (`wa:check`); `src/sheets/client.ts` (Sheets REST + service-account JWT, no SDK).
- `src/backup/*` + `scripts/backup-orders.ts`: Mac tool `preppr-orders` (docs/backup-orders.md). Reads WhatsApp Business chats from the owner's iPhone backup (decrypts with node:crypto, bplist parser, `sqlite.ts` = bun:sqlite or node:sqlite), feeds `src/domain/exportOrders.ts` (`OrderInput` → `extractFromInputs`, shared with chat exports), writes CSVs. Keep it free of db/flows imports so the Bun binary stays small. Installer: `deploy/mac/install.sh`.
- `src/admin/*`: read-only chat viewer behind an HMAC link from the CHATS command; `src/admin/kitchen.ts` = owner's kitchen page at `/admin/kitchen` (dishes CRUD, publish a menu from ticked sizes + cutoff, broadcast to copy, orders by route), link from the APP command (30-day token, same cookie). Tabs: Today (menu first, then broadcast, sales, what-to-make, orders by route from `dayOrders`), Dishes, Routes, and Customers (route picker, devices, .vcf/.csv import). Forms POST; Lax cookie + Sec-Fetch-Site/Origin check.
- `src/flows/orderPage.ts` + `src/domain/orderPage.ts`: customer order page `/order` (docs/order-page.md). One shared link; first order sets a random device cookie (`customer_devices`, sha256 only), later visits prefilled; a known number on a new browser sees masked details, its order is flagged and can't replace an existing one. Orders go into `orders` (`source = 'page'`), priced with `priceLines`; owner pinged per change via `send()`. `src/flows/dayOrders.ts`: owner views (kitchen page, `/how /what /orders /routes`) over `orders`. `src/flows/publicMenu.ts`: `orderableMenu` / `publicMenu` for the page; `src/domain/prep.ts`: `prepTotals` adds up unit sizes (oz/ml/g). `ORDER_CHANNEL=page` puts the `/order` link in broadcasts. Shared POST checks in `src/admin/http.ts`, in-memory limits in `src/lib/rateLimit.ts`. Kitchen-page menu saves after orders keep item ids (`keepItemIds`) and refuse dropping/repricing ordered dishes.
- `src/domain/routes.ts` + `src/flows/routes.ts`: delivery routes (kv `routes`: name + zips + towns; falls back to `AREAS`). A customer's route is `customers.area`. With zips/towns set, onboarding asks the full address and `routeFor` picks the route (zip first, then town; unsure = no route); else the area picker. `routedCfg` gives summary/ORDERS/AREA the saved names. Kitchen page Routes tab + per-order route picker; `/routes`, `/route <name>` (driver list), `/route <number> <name>`. Test-day guide: `docs/kitchen-test-day.md`.
- `src/signup/home.ts`: public home page `/` (Meta's Website platform URL); `/signup` without `?t=` shows an explanation page. `src/signup/privacy.ts`: `/privacy`, `/data-deletion`, `staticPageHeaders`.
- `src/signup/routes.ts`: Embedded Signup (Tech Provider, docs/tech-provider.md). Kitchen page card → signed `/signup` link (own CSP for Meta's SDK) → `/signup/complete` (code exchange with `ES_APP_SECRET`, `subscribed_apps`, kv `signup:<id>` with the token sealed by `src/lib/sealed.ts`). Webhook HMAC accepts `WA_APP_SECRET` or `ES_APP_SECRET`. `pnpm wa:signup:env` writes the ids + token into an env file.
- `src/shopify/`: new-order alerts for one Shopify store's staff (docs/shopify-alerts.md), off unless `SHOPIFY_*`/`STORE_*` are set. `POST /webhooks/shopify` (Shopify HMAC, store domain) → `alertOrder` → `send()`, else the `store_new_order` template. `STORE_NUMBERS` route to `handleStore` (STOP/START) after the owner check. Never store or log the order body.
- `src/db/schema.ts`: Drizzle schema; migrations in `drizzle/` run at startup.

## Rules that matter

- **Money is computed in code**, never by the model: the model returns item ids and quantities only (`priceLines`, `orderTotal` in `src/domain/order.ts`).
- **The rules parser must stay strict**: any doubt returns null so the model decides. `test/rules.test.ts` checks it never contradicts a fixture it answers; keep that passing when adding patterns.
- **All time comes from `ctx.now()` / `deps.now()`** (tests use a fake clock). Don't use `new Date()` in flows or jobs, except the worker's periodic scheduling.
- **Outbound sends are queued**; tests must `await h.drain()` before checking `h.wa.sent`.
- **Handlers can run more than once** (retries, crash recovery): keep writes idempotent (upserts, unique keys, `onConflictDoNothing`), and send via `send()` so idempotency keys dedupe replies.
- **Customer-supplied text is untrusted**: HTML-escape in `src/admin/routes.ts` (`esc`), write RAW to Sheets, never put message bodies into Sentry (`src/lib/sentry.ts` drops body/raw/text).
- **The 24 h customer-service window** is enforced in `send()`. The templates are the coexistence menu push (`daily_order_open`) and the Shopify staff alert (`store_new_order`), both utility. Meta blocks marketing templates to US numbers, so never put dishes, prices or promotions in a template.
- Schema changes: edit `src/db/schema.ts`, `pnpm db:generate`, commit the SQL and `drizzle/meta`. Don't hand-edit applied migrations.
- Tests use the `harness()` in `test/helpers.ts` (PGlite, `DryRunWaClient`, `FakeLlm`, fake clock, worker concurrency 1). Use `vi.mock` for failure injection, as in `test/reliability.test.ts`.
- Match the surrounding style: small modules, plain functions, short doc comments on exported functions, no classes except clients.

## Plan: split into core + modules (written 2026-12-06, not started)

Goal: one shared messaging system (`src/core/`) and separate modules (`src/modules/kitchen/`, `src/modules/shopify/`). A deployment turns modules on by settings. A new business type later = a new module folder, with no edits to core or the other modules. This is a move-and-wire refactor: **no behaviour change, no DB migration, no URL or env change for the running kitchen.**

### Ground rules for the session doing it
- First, ask the user to commit the uncommitted work on `main` (it's theirs). Then work on a branch, one commit per step below, each passing `pnpm typecheck && pnpm test && pnpm build`.
- Use `git mv` so history follows files. Don't rewrite test assertions; only update imports and the harness.
- Core never imports from `src/modules/`. Modules may import core, never each other. Step 1 adds a test that enforces this by scanning import lines.
- Keep `pnpm simulate` output the same before and after: save it at the start (with the fake model) and diff it at the end.

### Target layout
```
src/core/        app.ts, config.ts (core part), ctx.ts, index.ts
  wa/            today's src/wa/* (provider, send, normalize, statuses, signature, types)
  jobs/          worker.ts, queue.ts, watchdog core checks (no_inbound, send_failures, app_idle)
  inbound/       router.ts: storeWebhook, applyEvents, handleInbound, route (module dispatch)
  db/            client.ts, kv.ts, schema/core.ts (messages, raw_webhooks, inbox, outbox, wa_statuses, wa_contacts, kv, conversation_state)
  lib/           log, phone, time, sealed, sentry, rateLimit, env
  signup/        Embedded Signup, home, privacy (privacy text gets one section per module)
  module.ts      the Module type + registry
src/modules/kitchen/   flows/*, domain/*, admin/*, llm/*, jobs (cutoff, menuNudge, menuPush, sheetSync, watchdog menu checks), sheets/, schema.ts (customers, menus, products, orders, payments, customer_devices), config.ts, index.ts
src/modules/shopify/   orderAlert.ts, routes.ts, config.ts, index.ts
src/backup/            unchanged (separate Mac tool)
```
The drizzle config points at both schema files. The tables are the same, so `pnpm db:generate` must produce no new migration (check this).

### The Module contract (`src/core/module.ts`)
```ts
export type Module = {
  name: string;
  /** Phones that may always receive messages (rollout gate, today's isStaff). */
  staffPhones(cfg): string[];
  /** Phones this module recognises by role (kitchen owner, store staff). Checked in module order. */
  claims?(cfg, phone): boolean;
  /** Handle a message from a claimed phone, or (fallback module only) from anyone else. */
  handle?(ctx, msg, info): Promise<void>;
  /** The one module that gets unclaimed senders (kitchen: onboarding/customer). At most one. */
  fallback?: boolean;
  routes?(app, deps): void;          // HTTP routes (kitchen page, /order, /webhooks/shopify, /jobs/cutoff)
  periodic?(deps): Periodic[];       // timed jobs (menu nudge, sheet sync, kitchen watchdog checks)
  templates?(cfg): TemplateDef[];    // for pnpm wa:templates:sync
  onEcho?(deps, echo): Promise<void>; // coexistence: owner typed in the app (kitchen: pause bot for that customer)
  inboundFailed?(ctx, row, error): Promise<void>;
  privacy?: string;                  // HTML section for /privacy
};
```
Routing (`core/inbound/router.ts`): store the message and apply the rate limit, then the first module whose `claims` is true handles it. Otherwise the fallback module handles it, or it's tagged `unclaimed` with no reply. The order is fixed: kitchen claims owners before shopify claims staff. That reproduces today's order (owner → store staff → ownerOnly → customer).

### Steps (one commit each)
1. **Safety net.** Save the `simulate` output. Add `test/boundaries.test.ts` (core ↛ modules, module ↛ module). It starts as a list of expected failures and goes green by the end.
2. **Module contract + registry, no moves.** Add `module.ts`. Wrap today's code as `kitchenModule` and `shopifyModule` objects that call existing functions. `route()`, `isStaff`, `registerShopify`, worker periodic tasks and template sync all go through the registry.
3. **Config split.** Core settings (WhatsApp, DB, Sentry, `PUBLIC_URL`, `ADMIN_SECRET`, `JOB_SECRET`, operators, `BOT_MODE`) stay in core. Each module parses its own settings and is on when they're present:
   - kitchen: `OWNER_NUMBERS` + `AREAS`
   - shopify: today's four settings

   `OWNER_NUMBERS`/`AREAS` stop being required when the kitchen is off. Optional `MODULES=kitchen,shopify` forces a list; a listed module with missing settings fails at startup. Today's `.env.assistant` must load unchanged.
4. **Untangle the shared files that read kitchen data:**
   - `coexistence.ts`: the echo pause moves to the kitchen's `onEcho`; history and contacts stay core.
   - `handoff.ts`, `review.ts` (REVIEW/BOT command text, held-reply ping): move to kitchen. `effectiveMode`/`replyAllowed` and the `bot:off` key stay core.
   - `watchdog.ts`: core checks stay; menu/summary/payment checks move to kitchen `periodic`. `healthReport` gets a section per module.
   - `inboundFailed`: the parser-down message moves to kitchen; core keeps the generic "something went wrong".
   - Rate-limit exemption: kitchen owners only today. Keep that exact rule by having the kitchen module supply it.
   - `ctx.llm`/`ctx.sheets`: leave in `Ctx` for now (optional), and mark them kitchen-only in the comment.
5. **Move files** into the layout above with `git mv`, folder by folder (wa, jobs, db/schema, kitchen flows/domain/admin/llm, shopify). Fix imports only.
6. **Tests and scripts.** `harness()` takes `modules` (default: kitchen, plus shopify when its env is passed). Scripts import from the new paths. `wa:templates:sync` reads `templates()` from enabled modules. `scripts/simulate.ts` stays kitchen.
7. **Store-only deployment check.** A test with only shopify on (no `OWNER_NUMBERS`):
   - boots
   - no kitchen routes (`/admin/kitchen` 404)
   - no kitchen timed jobs or "no menu" alarms
   - unknown senders get no reply
   - alerts work
8. **Docs.** Rewrite "Architecture" here for the new layout. Add `docs/modules.md` (contract, how to add a module, checklist). Remove this plan section.

### Done when
- Suite, typecheck and build are green. The `simulate` output is identical. The boundary test passes.
- `pnpm db:generate` makes no migration. The current `.env.assistant` boots with the same routes.
- A shopify-only env boots with no kitchen behaviour.
- Deploying it is a separate decision for the user (`railway up` after their OK).

### Later (not in this split)
Many businesses in one deployment: a `tenants` table, WhatsApp number → tenant, phone → role, settings and sealed secrets in the DB (`docs/platform-plan.md` M1–M4). The module contract above is written so that step only changes how `cfg` and the registry are built per tenant, not the modules.

## Docs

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

**Running now** (redeployed 2026-11-29, Railway `preppr.vybd.ai`, Neon `vybd`/`production` (`weathered-grass-18825116`, direct URL), Groq model): the full chat bot on Meta's test number. `OWNER_ONLY=0`, `ORDER_CHANNEL=bot`, `BOT_MODE=live`. Customers (≤5 verified test numbers) order in chat; onboarding asks the full address and picks the delivery route. Owner: plain chat for dishes/menu, `/how /what /orders /routes /route`, `CLOSE`; kitchen page (`/app`) for orders by route, dishes, routes. No cutoff cron (owner sends CLOSE). Sheet sync off until `GOOGLE_SERVICE_ACCOUNT_JSON` + `SHEET_ID`. WhatsForm removed 2026-11-29 (code + `form_responses`, migration 0011). Details: `docs/README.md`. Variables: `.env.assistant` → `sh scripts/railway-push-env.sh` → `railway up` (never `railway redeploy`).

**Built, not deployed** (tested with fakes only):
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

- `preppr-orders` (iPhone backup tool) tested only on a synthetic backup; confirm domain, ChatStorage columns, `@lid` share and message types with `--check` on the owner's Mac. Binaries need a public host (`PREPPR_BASE_URL` in `deploy/mac/install.sh`).
- Parser not yet evaluated on real customer messages (collect with `pnpm import:chat-export --fixtures`, or from the coexistence history sync: `messages.source = 'history'`).
- Coexistence webhook payload shapes (`message_echoes`, `history`, `state_sync`) are from Meta/BSP docs, parsed loosely; check them against real payloads on onboarding day.
- The Sheet and Sentry integrations are tested only against fakes/mocks.
- `docs/deployment-plan.md` refers to a README "How to test" checklist that doesn't exist; the pilot smoke list is in `docs/pilot-cloudflare.md`.
- Voice-note/image download + transcription is backlog (docs/production-readiness.md).
- CI runs tests on PGlite only; a real-Postgres CI job is still to add.
- Migrations run at startup on every instance; for multi-instance deploys run `pnpm db:migrate` as a separate step (see deployment plan).
