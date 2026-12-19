# Platform plan: from one tiffin bot to a multi-tenant business messaging agent

> **Tenancy (M1–M4, M11) superseded 2026-12-19** by [multi-business.md](multi-business.md): one database per business, no `tenant_id`. The connector, digest and cost parts are still proposals.

> File paths in this document are from before the core/modules split (2026-12-06). Today's layout: `docs/modules.md`.

Status: **proposal for review, 2026-11-14. Nothing here is implemented.** Written from a read of the repo on `main` (303 tests passing, typecheck clean). No code was changed.

Target: a platform where each tenant is a business with its own scoped agent on WhatsApp. MVP is "owner updates" for 2–3 Shopify stores (daily digest, threshold alerts, read-only Q&A), while the tiffin kitchen keeps running unchanged as tenant #1.

Contents: [1 Audit](#1-audit) · [2 Gap table](#2-gap-analysis) · [3 Data model](#3-proposed-data-model) · [4 Directory structure](#4-proposed-directory-structure) · [5 Milestones](#5-milestone-plan) · [6 Risks and open questions](#6-risks-and-open-questions)

## Decisions (2026-11-14)

These override the recommendations further down where they differ (the Q1 table and the "shared number" wording in sections 3–5 are kept for the record).

- **Q1: per-store number.** Each tenant has its own WhatsApp number and WABA; no shared platform number in the MVP. Consequences:
  - Tenant resolution is simply channel account → tenant. `channel_accounts.mode` stays `dedicated`; the "one tenant per phone" rule is dropped, so one person can own several stores.
  - Templates (`daily_store_summary`, `store_alert_*`) are submitted and approved per WABA. `wa:templates:sync --tenant` and the approval check in M5 become required for onboarding, not optional.
  - Each store needs a number: a new one, or its existing WhatsApp Business app number through coexistence. Owner updates go from the store's number to the owner's personal number, the same pattern as the kitchen.
  - Meta bills each store's WABA directly, so cost metering is for reporting and caps, not for re-billing.
- **Q2: Meta direct.** Two ways to connect a store's WABA to our code, to choose per store:
  - *Manual (works today, fine for 2–3 stores):* the store owns its portfolio and WABA, invites us as admin, and a Meta app in their portfolio delivers webhooks to us. Each store then has its own app secret, so `channel_accounts` also stores `app_secret_sealed` and a verify token, and webhooks arrive at `/webhooks/whatsapp/:routeKey` (M2).
  - *Tech Provider + Embedded Signup (already built, `docs/tech-provider.md`):* one app and one app secret for all stores, self-serve connect. Needs our business verification and App Review. Run it in parallel; it is not on the MVP's critical path.
- **Q3: Shopify through the app ecosystem,** not an admin-made custom app per store. See "Shopify access" below. Still needs a choice between custom distribution and an unlisted public app.
- **Q4: rates unknown for now.** `rates.json` starts with placeholder values clearly marked as unverified; the `pricing` object on Meta's status webhooks is recorded from M5 on and treated as the truth.
- **Q5: Anthropic for now,** behind a provider-neutral interface. Alternatives are listed under "LLM options" below.

### Shopify access (Q3)

Checked on 2026-11-14 against Shopify's docs and community threads; confirm in the Dev Dashboard before M6.

- Creating legacy custom apps in a store's admin is reported as removed since 2026-01-01. Apps are created in the Dev Dashboard.
- The client-credentials grant gives 24-hour tokens and only works for stores in the app owner's own organization, so it does not fit stores we don't own.
- For stores owned by others, the app is ours and each store installs it with OAuth (authorization-code grant or token exchange), which yields an offline token we seal in `connections`. This is the path to build.
- Distribution, to decide: **custom distribution** (an install link per store or Plus organization, no App Store review, one app per store) or **public, unlisted** (one app for every store, but App Store review plus the mandatory privacy webhooks). For 2–3 pilot stores, custom distribution is less paperwork; a public app is the route if this grows.
- Effect on the plan: M6 gains an OAuth install route (`/connect/shopify`, state + HMAC check) and `connections` stores the offline token; `tenant:secret` is then only needed for the app's client secret. The config-file onboarding still holds: the file names the shop, the install link completes the connection.

### LLM options (Q5)

| Option | Code needed | Trade-off |
|---|---|---|
| A. Anthropic (Haiku 5.5) with tool use | Tool loop in the existing Anthropic adapter | Least work, strongest tool calling; a second LLM vendor next to Groq |
| B. Stay on Groq / any OpenAI-compatible model | Tool calling added to `openai-compat.ts` | One vendor, low cost and latency; tool-call reliability depends on the model and needs the eval to prove it |
| C. OpenRouter | Same as B | One key, model per tenant by config; extra hop and markup |
| D. No tool loop: the model only picks one tool and its arguments (structured output, like `interpretOwner`), code runs it and formats the answer | None in the adapters; works on the current Groq setup | Cheapest and tightest scope, numbers never pass through the model; no multi-step questions, answers read as templates |

Plan: define `AgentLlm` so the provider is a per-tenant setting. Answer in three tiers: rules, then D (single tool pick), then A (tool loop) only for questions D can't route. The M9 eval is run against A and B so switching is a measured decision.

---

**Read first: the three decisions that shape everything else** (as proposed before the decisions above)

1. **Which WhatsApp number sends owner updates** (Q1 in section 6). Recommended for the MVP: one shared platform number that we own, with the tiffin kitchen staying on its own number. The data model supports both shared and per-tenant numbers.
2. **How deep the tenant refactor goes before the MVP.** Recommended: make the shared plumbing (webhooks, inbox, outbox, messages, window, send) tenant-aware now; leave the tiffin domain tables (customers, menus, orders, payments) single-tenant behind a guard that allows the ordering module for one tenant only. Composite keys for a second kitchen come later, as their own milestone.
3. **Numbers never come from the model.** The repo's existing rule ("money is computed in code") extends to the store agent: the model picks tools and words, all figures come from tool results computed in SQL/code.

---

## 1. Audit

### 1.1 Stack and runtime

| Area | What exists |
|---|---|
| Language/runtime | TypeScript (ESM), Node ≥ 20, pnpm. `tsup` bundles `src/index.ts` to `dist/index.js`. |
| HTTP | Hono on `@hono/node-server`. One process serves HTTP and runs the worker. |
| Database | Postgres through Drizzle. Prod: Neon (`preppr`/`main`). Tests and `pnpm dev` without `DATABASE_URL`: in-memory PGlite. Migrations in `drizzle/` (0000–0010) run at startup. |
| Queues | Three Postgres tables (`raw_webhooks`, `inbox`, `outbox`) drained by an in-process worker. Claims use an advisory lock, a 2-minute lease, one row per phone/recipient at a time, backoff arrays, dead-letter status. |
| LLM | `Llm` interface with four fixed structured-output calls (`parseMenu`, `parseProducts`, `interpret`, `interpretOwner`). Adapters: Anthropic SDK (`messages.parse` + zod) and an OpenAI-compatible client. Prod uses a Groq model. No tool use, no usage or cost logging. |
| WhatsApp | `WA_PROVIDER=meta|d360`. `WaProvider` = send, mark read, key check, webhook get/set, template list/create. Inbound auth: Meta HMAC (`WA_APP_SECRET` or `ES_APP_SECRET`) or 360dialog shared-secret header. |
| Other integrations | Google Sheets (REST + service-account JWT), Sentry (every `log.error`), WhatsForm webhook, Embedded Signup page. |
| Config | One zod-validated env (`src/config.ts`, about 45 variables) → one `Config` object passed everywhere as `ctx.cfg`. `ENV_FILE` picks the env file for scripts and Compose. |
| Deployment | Running: Railway (`railway up`), Neon, single instance. Also in the repo and never run: `deploy/pilot/` (Compose + cloudflared + R2 backup + cutoff cron Worker). Cutoff is triggered by an external cron hitting `/jobs/cutoff`. |
| Tests | Vitest, 25 files, 303 passing + 63 skipped (real-model evals, opt-in). `harness()` in `test/helpers.ts`: PGlite, `DryRunWaClient`, `FakeLlm`, fake clock, worker concurrency 1. Webhook fixtures in `test/fixtures/webhooks/`. CI: typecheck, test, build on PGlite only. |

Entry points: `src/index.ts` (server + worker), `scripts/*.ts` (ops and import CLIs), `scripts/backup-orders.ts` (separate Bun-compiled Mac tool).

### 1.2 What is actually running today

This matters for "nothing may break". Production is **not** the full chat-ordering bot. It is:

- Owner assistant on Meta's test number, `OWNER_ONLY=1`, `ORDER_CHANNEL=whatsform`.
- Kitchen page (`/admin/kitchen`, link from the APP command).
- One permanent WhatsForm: `/wf.js`, `GET /public/menu.json`, webhook `/webhooks/whatsform/<token>` → `form_responses`.
- Owner WhatsApp commands (`/how`, `/what`, `/orders`, `/message`) and plain chat for dishes and menus.

Built and tested with fakes only, not deployed: chat ordering, coexistence, 360dialog, `/order` page, Embedded Signup. So the regression surface is two things: the deployed owner-assistant paths (must not change at all), and the 303-test suite (must stay green without rewriting assertions).

### 1.3 Inbound message flow, end to end

```
POST /webhook | /webhooks/whatsapp          src/app.ts
  verifyInbound(cfg, headers, raw)          src/wa/provider/index.ts   (one secret set per deployment)
  storeWebhook → raw_webhooks (dedupe key)  src/flows/router.ts        (200 only after the insert)
  worker.kick()
worker tick                                  src/jobs/worker.ts, queue.ts
  claimRawWebhooks → processWebhook
    normalizeInbound(body) → InboundEvent[] src/wa/normalize.ts        (by shape, not provider)
    applyEvents: message → inbox; status → wa_statuses; echo → pause customer;
                 history → messages; contacts → wa_contacts; unknown → kept + alert
  claimInbox (one per phone, oldest first) → handleInbound
    insert messages row (receipt time) → rate limit → route():
      phone in cfg.ownerNumbers → handleOwner         src/flows/owner.ts, ownerChat.ts, catalog.ts
      cfg.ownerOnly → ignore
      blocked / human takeover → silent
      unknown + order_only + not asking to order → silent
      no customer row → onboarding                    src/flows/onboarding.ts
      else → handleCustomer                           src/flows/customer.ts (rules parser, then model)
    replies: send()/sendTemplate()                    src/wa/send.ts
      24 h window check (last inbound in `messages`) → rollout gate (BOT_MODE, BOT OFF) → outbox row
  claimOutbox (one per recipient) → wa.send(payload) → messages row (direction out)
status webhooks later update wa_statuses; watchdog alerts on undelivered summaries
```

Properties worth keeping: the raw body is stored before the 200; every step is idempotent (unique wamids, idempotency keys `<inbound wamid>:<n>`); a handler can run more than once; time comes from `deps.now()`; one row per phone at a time keeps conversations ordered without long transactions.

### 1.4 Codebase map

Labels: **R** = reusable as is (may gain a tenant parameter), **F** = needs refactor to become platform code, **T** = tiffin-only (becomes the ordering module).

| Module | Label | Notes |
|---|---|---|
| `src/jobs/queue.ts`, `worker.ts` (claim, lease, retry, dead-letter) | R | Core of the platform. Needs tenant in the claim key and a per-account client lookup in `outboxRow`. Periodic tasks are hardcoded tiffin jobs (F). |
| `src/db/client.ts`, `kv.ts` | R | `kv` is a global namespace (see 1.5). |
| `src/wa/normalize.ts`, `types.ts` | R/F | Already a normalized inbound event union. It is WhatsApp-shaped (`InboundMessage` is Meta's JSON) and drops `metadata.phone_number_id`, which is the tenant routing key. |
| `src/wa/provider/*`, `client.ts`, `errors.ts`, `signature.ts` | R/F | Good adapter boundary. Constructed once from global `Config`; needs to be built per channel account. |
| `src/wa/send.ts` (window, rollout gate, outbox enqueue, split) | F | The right single choke point. Window is keyed by phone only; staff check reads `cfg.ownerNumbers`; `BOT OFF` is one global kv key. A closed window drops the message with a log line, there is no template fallback. |
| `src/wa/statuses.ts` | R/F | Ignores the `pricing` object in status webhooks, which is the source of truth for cost metering. |
| `src/flows/router.ts` | F | `storeWebhook`/`applyEvents` are generic. `handleInbound`/`route` hardcode owner → `handleOwner`, else tiffin onboarding/customer. This is where principal + module routing goes. |
| `src/flows/state.ts` (`conversation_state`) | R/F | Generic state machine store, keyed by phone only; state names are tiffin's. |
| `src/flows/handoff.ts`, `review.ts`, `coexistence.ts` | R/F | Human takeover, held-reply review and echo-pause are platform concepts, written against `customers` and `cfg.ownerNumbers`. |
| `src/llm/anthropic.ts`, `openai-compat.ts`, `index.ts` | R/F | Transport is reusable. Interface is four tiffin calls; an agent loop with tools is new. |
| `src/llm/prompts.ts`, `rules.ts`, `types.ts` schemas | T | Tiffin prompts ("Indian home-cooked tiffin kitchen in Jersey City"), order/menu schemas. |
| `src/flows/customer.ts`, `onboarding.ts`, `payments.ts`, `owner.ts`, `ownerChat.ts`, `ownerDay.ts`, `catalog.ts`, `menuDraft.ts`, `customerAdmin.ts`, `dayOrders.ts` | T | The ordering module. `ownerChat`'s Save/Publish preview is the pattern to generalize for write confirmations later. |
| `src/flows/formMenu.ts`, `formScript.ts`, `formOrders.ts`, `orderPage.ts` | T | Order capture outside chat. Public URLs have no tenant in them. |
| `src/domain/*` | T | Menu, order pricing, ledger, products, summaries, imports. `lib`-like helpers inside (`money`, `parseAmount`) are generic. |
| `src/jobs/cutoff.ts`, `menuPush.ts`, `menuNudge.ts`, `sheetSync.ts` | T | Tiffin jobs. `menuPush` is the only template sender and the model for "text in window, template outside". |
| `src/jobs/watchdog.ts` | F | Mixes platform checks (backlog, no inbound, send failures) with tiffin checks (no menu, summary late, payments). Split. |
| `src/admin/*` | T/F | HMAC-link auth and POST checks are reusable; pages are tiffin. Token carries the owner phone but no tenant. |
| `src/signup/routes.ts`, `src/lib/sealed.ts` | R/F | Embedded Signup and AES-GCM sealing are exactly what per-tenant onboarding needs. Token is stored in `kv` sealed under `ADMIN_SECRET`. |
| `src/sheets/client.ts` | R | A connector in all but name (one global sheet). |
| `src/ops/checks.ts`, `scripts/wa-*.ts` | F | Useful per-tenant checks; all read the global env. |
| `src/lib/*` (time, phone, log, sentry, rateLimit, env) | R | `rateLimit` is in-memory (single instance). Logs and Sentry have no tenant tag. |
| `src/backup/*`, `scripts/backup-orders.ts`, `src/domain/exportOrders.ts`, `chatExport.ts` | T | Standalone Mac tool; unaffected by the platform work. |
| `test/helpers.ts` harness | R | Extend to seed several tenants; keep the single-tenant default. |

### 1.5 Hardcoded to one business, one number, one provider

- **One `Config` per process.** `ctx.cfg` is read about 370 times; `cfg.tz` alone 101 times, then `areas`, `ownerNumbers`, `kitchenName`, `orderChannel`, `coexistence`. Business settings (name, time zone, cutoff, areas, payment text, kitchen days) and platform settings (port, secrets, DB) live in the same object.
- **Roles from env.** Owner = `OWNER_NUMBERS`, operator = `OPERATOR_NUMBERS`. No staff role, no principal table. `needsOnboarding = !customer` means every non-owner is a customer.
- **One provider instance.** `createProvider(cfg)` once at startup; `deps.wa` is shared; `verifyInbound` checks one secret set; `storeWebhook` stamps `cfg.waProvider`.
- **Tenant routing key is thrown away.** `normalizeInbound` never reads `value.metadata.phone_number_id`.
- **Keys that assume one business:** `customers.phone` PK, `menus.date` unique, `products.name_key` unique, `conversation_state.phone` PK, `orders (menu_id, customer_phone)`, `kv.key`, queue claim keys (`phone`, `to`), window lookup by phone, kv keys `bot:off`, `form_link`, `owner_ctx:<phone>`, `menu_pushed:<id>`, `alert:*`.
- **One template**, defined in code (`menuTemplateDef`), named by env (`MENU_TEMPLATE`).
- **One sheet, one Sentry DSN, one LLM** per process.
- **Public URLs without a tenant:** `/order`, `/public/menu.json`, `/wf.js`, `/admin/kitchen`, `/signup`.
- **Copy and prompts** say "kitchen", "tiffin", "Jersey City"; currency is `$`.

### 1.6 Error handling, logging, fragile or half-finished

Solid: store-before-ack, idempotent handlers, leases, retry/backoff with dead-letter and alerts, classified send errors (`transient|rejected|config`), `ParserUnavailable` → owner gets the message, structured JSON logs, Sentry scrubbing of message text, watchdog with deduped alerts.

Fragile or unfinished (existing, independent of this plan):

1. Coexistence payloads (`smb_message_echoes`, `history`, `smb_app_state_sync`) are parsed from docs, never seen for real. Same for the WhatsForm payload and the 360dialog provider (never run against the sandbox).
2. `/order` page and Embedded Signup are untested on real devices / a real Tech Provider app.
3. `send()` outside the 24 h window logs and returns false. Fine for chat replies; wrong for alerts, where a dropped message is the failure.
4. Signup tokens sit in `kv` sealed under `ADMIN_SECRET`, the same secret that signs admin links. Rotating it loses the tokens; there is no key id beyond the `v1` prefix.
5. Periodic tasks run in every instance and are scheduled with `Date.now()`; only kv dedupe prevents double alerts. The cutoff depends on an external cron.
6. `rateLimiter` and the order-page limits are in memory: reset on deploy, not shared across instances.
7. Inbox concurrency (5) is global. One busy tenant would starve the rest; there is no fairness.
8. Watchdog finds cutoff summaries by `idem_key LIKE 'cutoff:%'`: behaviour coupled to a string prefix.
9. `GraphWaClient.send` falls back to a made-up wamid (`unknown-<ms>`) when the response has none, which breaks status correlation silently.
10. No LLM usage, latency or cost is recorded anywhere.
11. CI runs on PGlite only; migrations run at startup on every instance.
12. `docs/deployment-plan.md` §5 already sketches a `kitchens`-table refactor. This plan supersedes it (tenant ≠ kitchen); update that section when this is approved.

---

## 2. Gap analysis

| # | Layer | Exists today | Missing | Must change |
|---|---|---|---|---|
| 1 | **Channel gateway** | Normalized inbound union (`InboundEvent`), `Outbound` union (text/buttons/list/template), provider adapters (Meta, 360dialog), raw-store → normalize → inbox, outbox with idempotency, 24 h window check in `send()`, delivery statuses, one template + sync script, `customers.menu_opt_in`. | Channel-neutral envelope (current types are Meta JSON); channel account as a row; routing by `phone_number_id`; template registry with per-account approval status; consent per principal and purpose; STOP handling outside the ordering flow; cost metering; template fallback when the window is closed. | `normalize` keeps `phone_number_id`. `inbox`/`outbox`/`messages` carry tenant + channel account. Window keyed by (account, phone). `verifyInbound` and `createProvider` take a channel account, not global config. Outbox rows record category and template so cost can be attributed. |
| 2 | **Tenancy & identity** | Owner/operator lists in env; `customers` table; `isStaff()`. | `tenants`, `principals` (phone → role per tenant), staff role, resolution step, per-tenant settings, isolation tests. | `ctx` gains `tenant` and `principal`; `ctx.cfg` becomes platform config overlaid with the tenant's settings so existing flows read it unchanged. Router dispatches by role and enabled modules instead of `cfg.ownerNumbers.includes`. |
| 3 | **Connectors** | Google Sheets client (global), Embedded Signup token sealed with `sealed.ts`, WhatsForm webhook. | Connector interface, `connections` table with sealed credentials and a dedicated key, Shopify client (GraphQL Admin), webhook receiver with per-connection HMAC, backfill and reconciliation, tool registry in an MCP-compatible shape. | Move token sealing from `ADMIN_SECRET` to a `SECRETS_KEY` with a key version. Sheets becomes a connection of tenant #1 (later; not needed for the MVP). |
| 4 | **Event pipeline** | Raw webhook store with dedupe, shape detection, unknown-kept-and-alerted, replay (`wa:sync --from-db`). | Normalized business `events` table, per-tenant rules (instant / digest / ignore), batching, quiet hours, daily caps, threshold state (crossing, re-arm). | Generalize the raw store to accept non-WhatsApp sources (a `source` + `connection_id`), or add a sibling table with the same queue columns. Worker gains an event-normalize step and a rules step. |
| 5 | **Agent runtime** | Rules-first then model, strict schemas, ids-only model output checked in code, `conversation_state`, human takeover (4 h), held replies (`REVIEW`), rollout modes (shadow/assist/live). | Per-tenant agent config (instructions, modules, allowed tools), tool-calling loop, conversation history window, scope guard for off-topic requests, LLM usage metering, handoff target for non-kitchen tenants (operator). | `Llm` gains a generic tool-use call (Anthropic adapter first). Existing ordering flow is registered as the `ordering` module, untouched inside. Rollout mode and BOT OFF become per tenant. |
| 6 | **Scheduler** | In-process periodic tasks (60 s / 30 s), external cron for cutoff, kv "first time" dedupe, once-per-day nudges. | Durable per-tenant scheduled jobs in tenant time zones (digests, reminders, follow-ups), exactly-once claim, catch-up after downtime, per-tenant fairness. | New `scheduled_jobs` table using the same claim/lease code. Existing tiffin jobs keep their current triggers in the MVP; move them onto the scheduler later. |
| 7 | **Action safety** | Money computed in code; previews before Save/Publish; kitchen-page saves refuse repricing ordered dishes; 24 h window enforced centrally; Sentry scrubbing. | Tool permission model (read-only default), confirmation protocol for writes, `audit_log`, per-principal rate limits on agent use, redaction rules for tool results. | Tool registry enforces `readOnly` at the call site, not in the prompt. MVP registers no write tools at all. Every tool call and every outbound template is audited. |
| 8 | **Onboarding via config** | `.env` per deployment, `ENV_FILE`, `wa:check`, `wa:signup:env`, Embedded Signup page. | Tenant config files, validate/apply CLI, secret-setting CLI, per-tenant checks, a way to derive tenant #1 from the current env. | Tenant #1 must boot from today's env with no config file, so the Railway deployment needs no variable changes on the day of the refactor. |

---

## 3. Proposed data model

Conventions follow the repo: Drizzle, `text` enums, `timestamptz`, integer cents, jsonb for loose payloads. All new tables carry `tenant_id`. Existing shared tables gain `tenant_id integer not null default 1` (and `channel_account_id` where a number matters), so the first migration is additive and the running app keeps working during deploy.

### 3.1 Tenancy and identity

```
tenants
  id serial pk, slug text unique, name text, status text (active|paused|offboarded)
  tz text, locale text, currency text
  modules jsonb            -- ["ordering"] | ["owner_updates"]
  settings jsonb           -- module settings, validated by each module's zod schema
  agent jsonb              -- instructions, allowed tools, rollout mode (shadow|assist|live)
  budget jsonb             -- monthly message budget in cents, daily alert cap
  created_at, updated_at

channel_accounts           -- one sending identity on one channel
  id serial pk, channel text (whatsapp), provider text (meta|d360)
  mode text (dedicated|shared)         -- shared = platform-owned number serving several tenants
  external_id text                     -- phone_number_id (meta) or our route key (d360); unique per provider
  display_number text, waba_id text
  credentials_sealed text, key_version int
  webhook_secret_sealed text           -- d360 header secret; meta uses the app secret
  coexistence boolean, status text
tenant_channels (tenant_id, channel_account_id) pk     -- dedicated: exactly one tenant

principals                 -- who a phone number is, for one tenant
  id serial pk, tenant_id, phone text, role text (owner|staff|customer|operator)
  name text, status text (active|blocked)
  unique (tenant_id, phone)
  -- shared accounts: a phone may be owner/staff of only one tenant per account (checked by tenant:apply)

consents                   -- opt-in / opt-out, per purpose
  principal_id, purpose text (digest|alerts|menu_push), status text (in|out)
  source text (config|keyword|button|owner), at timestamptz
  pk (principal_id, purpose)
```

Resolution at ingest: channel account (from `phone_number_id` or the webhook path) → tenant (dedicated: the one tenant; shared: via the sender's principal row) → principal (row, or implicit `customer` when the tenant's module accepts unknown senders, else recorded and ignored).

Tenant #1's `customers` table stays as the ordering module's customer record. Its owners are seeded into `principals` from `OWNER_NUMBERS`; `cfg.ownerNumbers` is then derived from `principals`, so no flow changes.

### 3.2 Messaging

```
raw_webhooks   + tenant_id null, channel_account_id null, source text default 'whatsapp'
inbox          + tenant_id, channel_account_id, principal_id null
outbox         + tenant_id, channel_account_id,
                 category text (service|utility|marketing|authentication), template text null,
                 purpose text null      -- digest | alert | reply | menu_push | ops
messages       + tenant_id, channel_account_id, conversation_id null     (this is the message log)
wa_statuses    + tenant_id, pricing jsonb null                           (billable, category, model from Meta)
conversation_state  + tenant_id; unique (tenant_id, phone) replaces pk(phone)

conversations
  id serial pk, tenant_id, channel_account_id, principal_id null, phone text
  module text, last_inbound_at, window_expires_at
  handoff_until timestamptz null, handoff_reason text null
  unique (channel_account_id, phone)

message_costs              -- one row per billable outbound message
  outbox_id pk, tenant_id, channel_account_id, category, template null, country text
  est_cents int            -- from the rate card at send time
  billed boolean null      -- from the status webhook's pricing object, when it arrives
  sent_at
  index (tenant_id, sent_at)

templates                  -- approval state per account; definitions live in code
  channel_account_id, name, language, category, status text, checked_at
  pk (channel_account_id, name, language)
```

Queue claims change from `distinct on (phone)` to `distinct on (channel_account_id, phone)`; same for `to`. The 24 h window is read from `conversations.window_expires_at` (set when an inbound message is recorded) instead of scanning `messages`.

### 3.3 Connectors, events, rules, scheduling, safety

```
connections
  id serial pk, tenant_id, kind text (shopify|google_sheets)
  external_id text         -- shop domain
  route_key text unique    -- random; path segment of the webhook URL
  credentials_sealed text, key_version int, scopes text[]
  status text (active|error|revoked), last_ok_at, last_error text
  unique (tenant_id, kind, external_id)

events                     -- normalized business events
  id bigserial pk, tenant_id, connection_id, type text        -- order.created, inventory.level_changed, ...
  dedupe_key text unique   -- <connection>:<topic>:<provider event id>
  occurred_at, received_at, payload jsonb                     -- trimmed: no customer PII
  status + queue columns (pending → evaluated)
  index (tenant_id, type, occurred_at)

subscriptions              -- per-tenant rules
  id serial pk, tenant_id, rule text (large_order|low_stock|daily_digest)
  mode text (instant|digest|ignore)
  params jsonb             -- { min_total_cents }, { threshold, per_sku }, { at: "08:00" }
  audience text (owner|staff) or principal_id
  quiet_hours jsonb null, enabled boolean
  unique (tenant_id, rule, audience)

notifications              -- what a rule decided to tell someone; batching happens here
  id bigserial pk, tenant_id, principal_id, subscription_id, event_id null
  kind text, summary jsonb, state text (pending|batched|sent|rolled_into_digest|dropped)
  batch_key text           -- <principal>:<rule>:<window start>
  outbox_id null, created_at

alert_state                -- threshold crossings, so low stock fires once until restocked
  tenant_id, rule, subject text (inventory_item:location), armed boolean, last_value int, updated_at
  pk (tenant_id, rule, subject)

scheduled_jobs
  id bigserial pk, tenant_id, kind text (digest|reconcile|reminder|follow_up)
  run_at timestamptz, dedupe_key text unique      -- digest:<tenant>:<local date>
  payload jsonb, + queue columns

audit_log
  id bigserial pk, tenant_id, actor_kind text (agent|principal|system|operator), principal_id null
  action text              -- tool name, template send, config apply, secret set
  input jsonb (redacted), outcome text (ok|refused|error), detail text, at
  index (tenant_id, at)

llm_usage
  id bigserial pk, tenant_id, purpose text, model text, input_tokens, output_tokens, ms, at
```

### 3.4 Shopify mirror (owned by the connector)

A small local copy, so digests and Q&A are SQL over our own tables, fast, and testable with fixtures. Fed by webhooks, corrected by a reconciliation job.

```
shopify_orders      (connection_id, order_id) pk, tenant_id, name text (#1001), created_at, cancelled_at null
                    total_cents, currency, financial_status, fulfillment_status, line_count, units
shopify_order_lines (connection_id, order_id, line_id) pk, variant_id, title, qty, unit_cents
shopify_variants    (connection_id, variant_id) pk, product_title, variant_title, sku, inventory_item_id
shopify_inventory   (connection_id, inventory_item_id, location_id) pk, available int, updated_at
```

No customer names, emails, phones or addresses are stored. That keeps us out of most of Shopify's protected-customer-data obligations and shrinks the blast radius of a leak.

### 3.5 What deliberately does not change in the MVP

`customers`, `menus`, `products`, `orders`, `payments`, `form_responses`, `customer_devices`, `wa_contacts`, `kv` get a `tenant_id default 1` column for later, but their keys and queries stay as they are. A startup check refuses to enable the `ordering` module for more than one tenant. Making ordering multi-kitchen (composite keys, filtered queries, tenant in public URLs) is milestone M11, after the MVP.

---

## 4. Proposed directory structure

```
src/
  index.ts, app.ts               composition only: build platform, register modules and routes
  platform/
    config.ts                    platform env (port, DB, secrets, Sentry, default LLM)
    tenancy/                     tenants.ts, principals.ts, resolve.ts, tenantConfig.ts (zod), apply.ts
    channels/
      envelope.ts                channel-neutral inbound/outbound types
      gateway.ts                 send(), sendTemplate(), window, consent, rollout gate   (today: wa/send.ts)
      accounts.ts                channel account lookup, client cache
      templates.ts               registry + approval status
      cost.ts                    rate card, message_costs, budget checks
      whatsapp/                  today's src/wa/* (normalize, provider/, client, errors, signature, statuses)
    queue/                       today's jobs/queue.ts + worker.ts, with pluggable row handlers
    events/                      ingest.ts (raw → events), rules.ts, notifications.ts, batching.ts
    scheduler/                   jobs.ts (claim/run), planner.ts (next digest per tenant)
    agent/                       runtime.ts (tool loop), tools.ts (registry, readOnly gate), scope.ts, handoff.ts
    safety/                      audit.ts, redact.ts, secrets.ts (today: lib/sealed.ts + key versions)
    ops/                         watchdog (platform checks), health, checks
  connectors/
    types.ts                     Connector = { kind, verifyWebhook, normalize, tools[], check, backfill }
    shopify/                     client.ts (GraphQL Admin), webhooks.ts, mirror.ts, reconcile.ts, tools.ts
    sheets/                      today's src/sheets/client.ts
  modules/
    types.ts                     Module = { name, settingsSchema, roles, handle(ctx, msg), jobs?, routes?, templates? }
    ordering/                    today's flows/, domain/, llm/prompts+rules, jobs/{cutoff,menuPush,menuNudge,sheetSync},
                                 admin/, tiffin watchdog checks  (moved with git mv, no logic edits)
    owner-updates/               digest.ts, alerts.ts, qa.ts, templates.ts, settings.ts
  llm/                           adapters; `Llm` (existing four calls) + `AgentLlm` (tool use)
  db/                            schema split: schema/platform.ts, schema/ordering.ts, schema/shopify.ts
  lib/, backup/                  unchanged
tenants/                         one JSON file per tenant, no secrets, validated by zod
  tiffin.json  (optional: tenant #1 boots from env without it)
  example-shopify-store.json
scripts/
  tenant-apply.ts, tenant-check.ts, tenant-secret.ts, cost-report.ts, shopify-check.ts, shopify-backfill.ts
```

Two rules for the move:

- **File moves are their own commits** (`git mv` + import paths only), done after M3 when routing already goes through the module interface. Until then new code lands in `src/platform/` and existing files stay put.
- **Dependency direction:** `modules/*` and `connectors/*` import `platform/*`; `platform/*` never imports a module or a connector. `backup/` keeps its no-db/no-flows rule.

**Connector tools, MCP-style.** Each tool is a plain object: `{ name, description, inputSchema (zod → JSON Schema), readOnly, handler(ctx, input) → JSON }`. That is the MCP tool shape, so the in-process agent calls handlers directly now, and a thin MCP server (streamable HTTP, per-tenant bearer token) can expose the same registry to other agents later without rewriting connectors. The MCP server is not in the MVP.

Tenant config example (what onboarding a store means):

```json
{
  "slug": "acme-candles", "name": "Acme Candles", "tz": "America/Chicago", "currency": "USD",
  "modules": ["owner_updates"],
  "channel": { "account": "platform-updates" },
  "principals": [{ "phone": "+13125550123", "role": "owner", "name": "Sam" }],
  "connections": [{ "kind": "shopify", "shop": "acme-candles.myshopify.com" }],
  "rules": {
    "daily_digest": { "mode": "digest", "at": "08:00" },
    "large_order":  { "mode": "instant", "min_total_cents": 25000 },
    "low_stock":    { "mode": "digest", "threshold": 5 }
  },
  "budget": { "monthly_cents": 1500, "max_alerts_per_day": 5 },
  "agent": { "instructions": "Answer questions about this store's orders and stock only." }
}
```

Secrets never go in the file: `pnpm tenant:secret set acme-candles shopify.token` reads from stdin, seals with `SECRETS_KEY`, stores in `connections`.

---

## 5. Milestone plan

Each step ships on its own, deploys to Railway with only tenant #1 present, and leaves the tiffin deployment's env and URLs untouched. "Suite green" below means `pnpm typecheck && pnpm test && pnpm build` with **no edits to existing assertions**; harness changes are allowed.

### The regression gate (applies to every milestone)

1. Suite green.
2. **Golden day:** `pnpm simulate` output (fake LLM, fake clock) is committed as a snapshot in M0; any diff fails CI.
3. **Replay:** on a Neon branch of prod, reset `raw_webhooks` to pending and run the new build with `WA_DRY_RUN=1`; the outbox it produces must equal the recorded outbox (recipient, payload, idempotency key). `wa:sync --from-db` already does the replay half.
4. **HTTP smoke** against the deployed build: `/health`, `/public/menu.json`, `/wf.js`, kitchen page login link, WhatsForm webhook with the stored sample.
5. Deploy with `railway up`; owner sends `/what` and gets the same answer shape.

### M0. Safety net (no behaviour change)

- Golden-day snapshot test; replay script (`scripts/replay-compare.ts`); HTTP smoke script.
- CI job on real Postgres (already an open item).
- Record this plan's decisions (Q1–Q4) in this doc.

Accept: gate steps 1–4 run and pass on current `main`; CI runs both PGlite and Postgres.

### M1. Tenant and channel-account tables; tenant #1 from env

- Migration: `tenants`, `channel_accounts`, `tenant_channels`, `principals`; `tenant_id default 1` (+ `channel_account_id default 1` where listed in 3.2) on existing tables. Additive only.
- Startup bootstrap (idempotent): upsert tenant 1, its channel account and owner/operator principals from the current env.

Accept: migration applies cleanly on a Neon branch of prod and on PGlite; app boots with today's `.env.assistant` unchanged; regression gate passes; no code path reads the new columns yet.

### M2. Tenant-aware plumbing

- `normalizeInbound` keeps `phone_number_id`; ingest resolves channel account → tenant; unknown account = kept in `raw_webhooks` + alert (`webhook_unknown_account`), never routed.
- `inbox`/`outbox`/`messages` rows stamped with tenant and account; claim keys include the account.
- Worker builds `ctx` per row: `ctx.tenant`, and `ctx.cfg` = platform config overlaid with tenant settings. Provider client comes from the account registry.
- Window check, `BOT OFF`, rollout mode become per tenant (tenant 1 keeps the kv key `bot:off`).
- Second webhook path for 360dialog accounts: `/webhooks/whatsapp/:routeKey`. Existing paths keep working for tenant 1.
- Logs and Sentry get a `tenant` tag.

Accept: gate passes. New tests: (a) two channel accounts in one harness, a message to account B creates no tiffin rows and no reply from account A's client; (b) outbound for B uses B's credentials; (c) the same customer phone on A and B has independent 24 h windows; (d) a webhook for an unknown `phone_number_id` is stored, alerted, and not processed.

### M3. Principals and module routing

- `Module` interface; `ordering` module wraps today's `route()` logic unchanged (owner → `handleOwner`, else onboarding/customer).
- Router: tenant → principal → role → module. `cfg.ownerNumbers` derived from `principals`.
- Guard: `ordering` enabled for at most one tenant.
- A stub `owner_updates` module that records the message and stays silent.

Accept: gate passes. New tests: tenant with `owner_updates` only: an unknown sender gets no reply and is tagged `unknown_silent`; an owner principal reaches the stub; enabling `ordering` on two tenants fails at startup with a clear error.

### M4. Tenant config files and secrets

- `tenants/*.json` schema; `pnpm tenant:check` (validate, show diff against DB), `tenant:apply` (idempotent upsert, audited), `tenant:secret set|rotate` (stdin only).
- `SECRETS_KEY` with key versions; `connections` table; move Embedded Signup tokens from kv/`ADMIN_SECRET` to `channel_accounts` (read old location as fallback).
- `audit_log` table, written by apply and secret commands.

Accept: applying the same file twice changes nothing; a secret never appears in stdout, logs, Sentry or `audit_log` (test greps for it); unseal with a wrong key returns null and the connection shows `error` in `tenant:check`; gate passes.

### M5. Template registry, message log fields, cost metering

- Template definitions in code per module; `templates` status table; `wa:templates:sync --tenant`. `sendTemplate` refuses a template that isn't `APPROVED` on that account.
- Outbox rows carry `category`, `template`, `purpose`. `message_costs` written at send time from a rate card (`rates.json`: country × category, effective date); status webhooks fill `billed` from Meta's `pricing` object.
- `pnpm cost:report [--tenant] [--month]`; budget check helper (used in M8).
- `daily_order_open` moves into the registry with identical name, language and body.

Accept: golden day unchanged; a simulated tiffin day yields a cost report with the expected counts by category; an unapproved template send is refused, logged and audited; a status webhook fixture with `pricing` updates `billed`.

### M6. Shopify connector, read-only

- Connection setup from config + secret; `pnpm shopify:check <tenant>` (auth, scopes, webhook subscriptions, last event).
- GraphQL Admin client with retry and rate-limit handling; backfill of the last N days of orders, variants and inventory; nightly reconciliation job.
- Webhook endpoint `/webhooks/shopify/:routeKey`: HMAC over the raw body, store raw, 200, worker normalizes to `events` and updates the mirror. Topics: `orders/create`, `orders/updated`, `orders/cancelled`, `inventory_levels/update`, `products/update`, `app/uninstalled`.
- Tool registry with read-only tools: `sales_summary(from, to)`, `orders_list(from, to, min_total?)`, `order_lookup(name)`, `top_products(from, to)`, `inventory_low(threshold?)`, `inventory_lookup(query)`. All return computed figures.

Accept: fixture tests for each topic including duplicate and out-of-order deliveries; bad HMAC → 401 and nothing stored; reconciliation repairs a deliberately dropped webhook; an end-to-end run against a Shopify dev store (create order → event row within seconds); a schema test asserts the mirror has no customer PII columns; revoked token marks the connection `error` and alerts the operator once.

### M7. Scheduler and daily digest

- `scheduled_jobs` with the queue's claim/lease; planner inserts the next digest per tenant in its time zone (`digest:<tenant>:<local date>`).
- Digest composer: yesterday's orders, revenue, units, top products, low-stock list, pending alerts rolled in. Numbers from SQL.
- Delivery: window open → one text; closed → utility template `daily_store_summary` carrying only the headline counts, with a **Details** quick reply that opens the window for the full text. Consent (`digest`) required; STOP / "Pause updates" recorded in `consents`.

Accept (fake clock): exactly one digest per tenant per local day across restarts and with two workers; downtime over the send time → sent once on recovery, not for days missed beyond one; closed window → template, open window → text; no digest for an opted-out principal; cost rows written; empty day sends a short "no orders" line or nothing, per tenant setting.

### M8. Threshold alerts

- Rules engine over `events`: `large_order` (total ≥ threshold), `low_stock` (available crosses from above to at/below threshold; re-arms when restocked).
- Batching window (default 10 min) per principal and rule; quiet hours; `max_alerts_per_day`; monthly budget. Over the cap or budget, alerts are rolled into the next digest and the owner is told once.
- Templates: `store_alert_orders`, `store_alert_stock` (utility). In-window alerts go as text.

Accept: five large orders in ten minutes → one message listing five; stock oscillating around the threshold → one alert per crossing below; alert during quiet hours is held until they end; cap reached → `rolled_into_digest` and visible in the next digest; replayed webhooks create no duplicate notifications.

### M9. Owner Q&A, read-only agent

- Rules first for the common asks ("sales today", "yesterday", "low stock", "order 1042"); otherwise a tool-use loop (max steps, timeout) limited to the tenant's allowed read-only tools.
- Scope guard: system prompt names the business and the job; off-topic requests get a fixed reply; no general chat. Replies state the time range and "as of" time.
- `llm_usage` and `audit_log` rows per call; per-principal rate limit; model failure → "I couldn't check that right now" + operator alert, never a guessed number.
- Eval fixtures (`test/fixtures/store-questions.json`) with a real-model eval script like `pnpm test:owner`.

Accept: every currency amount and count in a reply appears in a tool result of that turn (checked in tests and in the eval); off-topic and write requests ("refund order 1042", "write me a poem") get the fixed refusal and are audited; the registry throws if a non-read-only tool is registered while the tenant has no write permission; eval pass rate meets a target we set after the first run; a customer-role principal on the same tenant cannot reach the agent.

### M10. Pilot: onboard stores 2 and 3

- `docs/store-onboarding.md` (custom app steps for the store owner, opt-in wording, what we store), per-tenant `/health` section, runbook entries (token revoked, webhook stopped, budget hit, opt-out).
- One week in `shadow` (digests and alerts stored as suppressed, reviewed by us), then `live`.

Accept: both stores onboarded from config files only, no code change; a week of digests matches Shopify's own reports for orders and revenue; cost per tenant visible in `cost:report`; tiffin gate still passes.

### After the MVP (not scheduled)

- **M11.** Ordering module multi-kitchen: composite keys, tenant-filtered queries (or Postgres RLS), tenant in public URLs, two-kitchen leak test.
- **M12.** MCP server over the tool registry.
- **M13.** Write actions: confirmation protocol (generalize Save/Publish previews), per-tool permission, audit review.
- **M14.** Move tiffin jobs onto the scheduler; split periodic tasks from the worker loop; per-tenant fairness in claims.
- Other channels (Telegram, Slack, SMS) behind the envelope; admin UI.

M5 and M6 are independent and can run in parallel. M7 needs M5 and M6. M9 needs M6 only, so Q&A can ship before alerts if that is the more useful demo.

---

## 6. Risks and open questions

### Questions for you

**Q1. Which number sends owner updates?** This decides M2's shape and the Meta paperwork.

| | Shared platform number (ours) | Each store's own number |
|---|---|---|
| Meta onboarding | Once | Per store (WABA, display name, number) |
| Templates | Approved once | Approved per WABA |
| Store owner needs | Just WhatsApp | A WhatsApp Business number, or willingness to register one |
| Who pays Meta | We do, then bill | The store (or us through a BSP) |
| Policy fit | The business is us; job = "updates about your connected store". Fits if the Q&A stays narrow. | Cleanest reading of "a specific business's agent" |
| Later customer-facing agents for the store | Needs their own number anyway | Already there |

Recommendation: shared number for the MVP, own number per tenant when a store wants a customer-facing agent. One consequence: on a shared number, a phone can be owner/staff of only one tenant.

**Q2. Provider for that number:** our own WABA on Meta direct (needs our business verification) or 360dialog (faster, monthly fee per number)? The Tech Provider work in `docs/tech-provider.md` is not required for the shared-number MVP.

**Q3. Shopify access.** You specified a per-store custom app. Please confirm with one of the pilot stores how they can create it today: my understanding is that Shopify stopped creating legacy admin-made custom apps for new setups in 2026 and moved this to the Dev Dashboard, where tokens are short-lived (client-credentials grant) and need refreshing. I have not verified this against current Shopify docs; it changes the connector's auth code, not the design. Scopes needed: `read_orders`, `read_products`, `read_inventory` (plus `read_all_orders` if digests should compare beyond 60 days).

**Q4. Billing facts I could not verify.** The plan takes your statement as given: since 2026-10-01, service messages and in-window utility templates are billed per message. The `pushMenu` doc comment in `src/jobs/menuPush.ts` still calls the in-window menu "(free)", and other docs may assume the same (not checked). Please point me to the rate card you're working from, so `rates.json` starts from real numbers and so we know whether in-window text or a template is cheaper for an alert.

**Q5. LLM for the agent.** Prod runs a Groq model through the OpenAI-compatible client, which has no tool-use code today. Simplest: the store agent uses the Anthropic adapter (Haiku 5.5 for routing and answers, per-tenant override possible) while tiffin stays on its current model. OK to add an Anthropic key to the deployment?

**Q6. Digest content and timing.** One digest a day at a fixed local time, covering "yesterday"? Should an empty day send anything? Are staff recipients needed in the MVP or owners only?

**Q7. Who are the 2–3 stores,** and do they share an owner or agency? (Affects the one-tenant-per-phone rule on a shared number.) Rough order volume per day sets the batching defaults.

**Q8. Naming.** The platform is more than Preppr-the-tiffin-bot. Keep the repo and name, or treat "Preppr" as the ordering module's product name? No code depends on the answer yet.

### Risks

| Risk | Why it matters | Mitigation in the plan |
|---|---|---|
| Refactor breaks the kitchen | The owner uses it daily; she is the first customer | Additive migrations, tenant #1 from unchanged env, regression gate with golden day + prod replay, file moves as separate commits, domain tables untouched until M11 |
| Meta policy (no general-purpose assistants) | Account-level enforcement would take down every tenant on that WABA, including digests | Scoped instructions per tenant, tool allow-list, fixed off-topic refusal, rules-first answers, no open chat; keep the tiffin number on a different WABA from the shared updates number |
| Digest template classified as marketing | Marketing templates are blocked to US numbers and cost more | Template body carries counts and a date only, no product names, prices or promotions; details move to the in-window reply; submit early (M5) because approval takes time |
| Message cost creep | Per-message billing makes chatty alerts a real cost | Digest by default, batching, daily cap, monthly budget with downgrade-to-digest, `message_costs` from day one, estimates checked against Meta's `pricing` |
| Model states a wrong number | An owner acts on it | Figures only from tool results, test + eval assert it, time range echoed in every answer, model failure never falls back to a guess |
| Cross-tenant leak | Trust-ending | Tenant resolved once at ingest and carried on the row; tools receive `ctx.tenant` and cannot take a tenant argument; two-tenant leak tests from M2; domain tables guarded to one tenant |
| Credential compromise | Shopify tokens for several stores in one DB | Sealed with a dedicated versioned key held outside the DB, read-only scopes, no PII mirrored, `audit_log`, rotate command |
| Shopify webhooks missed or reordered | Wrong digest, missed alert | Dedupe key per event, mirror upserts by id + `updated_at`, nightly reconciliation, digest computed from the mirror after reconciliation |
| Single process, single instance | A stuck tenant or deploy delays everyone | Claim keys per account, durable `scheduled_jobs` with catch-up, per-tenant caps; multi-instance and fairness are M14 |
| Unverified assumptions already in the repo | Coexistence, 360dialog and WhatsForm payloads are still doc-derived | Unchanged by this plan, but M2 touches the same code: capture real payloads into fixtures before or during M2 if the staging number is available |
| Scope creep into a generic framework | The MVP is three stores | Only two modules exist; no MCP server, admin UI, write actions or new channels until after M10 |

### Not decided here

Pricing and billing of tenants, data retention per tenant, offboarding/export, and whether the shared number later needs per-tenant display branding. None block M0–M4.
