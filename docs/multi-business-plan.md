# Plan: one Vybd number for three businesses

> **Superseded 2026-12-19** by [multi-business.md](multi-business.md): customers text each business on its own number, and each business has its own database instead of a `business_id` column. Still useful here: shop data (Clover, Shopify), the shopping list, and the checked facts.

Written 2026-12-15. Not started. Read this before building it. It builds on branch `feat/ops-module` (team and shifts, uncommitted; see `ops.md`).

## Goal

Three businesses text one Vybd WhatsApp number, either 1:1 or in their own WhatsApp group with the bot. It does two things:

1. **Answers from their shop data.** Sales, top items, orders and low stock, pulled from **Clover** or **Shopify**.
2. **Coordinates the team in chat.** Staff timings (shifts, already built), a shopping list ("we need 2 bags rice"), and later small tasks.

## Decided

- **One number, one deployment, one database** for all three. This reverses Q1 in `platform-plan.md` (2026-11-14), with Ashwin's yes on 2026-12-14.
- **A new deployment, separate from the kitchen.** The kitchen keeps its own service, number and database. The new one runs the same code with `MODULES=ops,pos`, so kitchen behaviour can't change.
- **Numbers come from code.** Every figure is computed in SQL from synced data. Any model only picks an action, never a number. Same rule as the kitchen.
- **Modules stay separate.** Shop data is a new `pos` module; coordination stays in `ops`. They don't import each other (`modules.md`).

## Questions for Ashwin (needed before M1 ends)

1. The three businesses: name, owner's WhatsApp number, time zone, Clover or Shopify, and the managers' and staff's numbers.
2. Which number Vybd uses. It must be **API-only**: Meta doesn't allow groups on numbers that also run the WhatsApp Business app (coexistence).
3. Is the number's business account an **Official Business Account**? Groups need it (see Facts). If not, apply now; it isn't guaranteed.
4. Hosting budget: always-on Render plan + Neon. Prices aren't checked in this doc.

## Facts checked 2026-12-14/15 (recheck before building on them)

- **WhatsApp Groups API:** at most **8 people per group**, including the business, so roughly 7 people per business. Groups need an Official Business Account and aren't available on Business app numbers. Joining is invite-only by link, and the API can't add people directly; removing them is supported. Error 131204 means the group is full. Source: Meta Groups API docs (developers.facebook.com/documentation/business-messaging/whatsapp/groups/). One third party also says a 100k messaging limit is needed; Meta's pages don't say so. Check in M3.
- **Clover:** for one merchant, the owner can create a merchant-specific API token in their dashboard, sent as a Bearer token. Apps acting for other merchants use OAuth v2 (expiring access + refresh token). Read inventory with `GET /v3/merchants/{mId}/inventory/items`; orders have their own scopes. Source: docs.clover.com ("Create merchant-specific API token", "OAuth flows in Clover"). Check whether a token the merchant made can legally be used by us for production, or whether we need an app. Region matters (US).
- **Shopify:** admin-made custom apps are reported removed since 2026-01-01. Stores we don't own install our app from the Dev Dashboard by OAuth and give an offline token (`platform-plan.md`, "Shopify access"). Use custom distribution: an install link per store.

## How it works

**Tenancy.**
- New table `businesses`: id, slug, name, time zone, settings JSON.
- `team_members` gets `business_id`, and `(business_id, phone)` becomes unique instead of `phone`. Owners move from `OPS_OWNER_NUMBERS` to rows with role `owner`.
- Every `ops` and `pos` table gets a `business_id`, and every query filters by `ctx.business`.
- **Routing:**
  - A group message goes to the group's business.
  - A 1:1 message goes to the sender's business.
  - A phone in two businesses gets "Which business? 1 Masala Cafe, 2 …", and the choice lasts until `SWITCH`.
  - An unknown sender gets one short "This number is for invited businesses" reply, then silence.
- **Core plumbing stays single-account:** one number, so `raw_webhooks`, inbox, outbox and the 24 h window are unchanged. Tenancy sits inside the modules plus one core hook that resolves the business.

**Groups.**
- `group_id` maps to a business.
- In a group the bot is quiet. It answers only:
  - a message that starts with a keyword (`SALES`, `BUY`, `SHIFTS`, …),
  - a message that mentions it,
  - a strict "need/buy/out of …" line. It confirms these with one short reply, with an Undo button for that business's managers.
- Everything else in the group is ignored and not stored beyond what core already logs. Group text never goes to a model in this plan.
- **Without an Official Business Account,** the same features work 1:1, and `TELL TEAM <text>` sends a message to the business's team one by one. Build this first; groups are added on top.

**Coordination (`ops`).**
- Shifts: built; make them tenant-aware.
- **Shopping list:** table `buy_items` (business, text, qty, unit, requested_by, status open/bought/dropped, bought_by, timestamps), with append-only events in `ops_events`.
  - "need 2 bags rice", "buy milk", "out of paneer" add an item.
  - `BUY` lists them; "bought rice" or `BOUGHT 3` marks one bought.
  - Managers get one list a day at a time they choose.
  - The reader is strict code, like `parseShift.ts`.
- Tasks ("Ravi clean fryer Fri"): later, same pattern.

**Shop data (`pos` module, new).**
- Table `connections` (business, kind `clover|shopify`, shop or merchant id, token sealed with AES-GCM like the signup tokens, status, last_sync_at, last_error). Tokens are never logged or put in Sentry.
- Mirror tables: `pos_orders` (business, source, external id, placed_at, total_cents, status), `pos_order_lines`, `pos_items` (with stock where the source has it).
- **Sync:** a periodic job every 10 min pulls changes since `last_sync_at` (incremental, idempotent upsert by external id). Shopify order webhooks are added later; the existing `shopify` module's webhook code is reused.
- **Commands:**
  - `SALES` (today so far vs the same weekday last week), `SALES WEEK`, `TOP` (items, 7 days).
  - `LOW` (items under a set level), `ORDER 1234`.
  - Optional morning summary to the owner.
  - Answers come only from the mirror, with "as of <last sync>". A failed sync says so instead of showing stale numbers as current.
- **Connecting:**
  - Shopify: an install link from the owner's chat (`CONNECT SHOPIFY`), then OAuth.
  - Clover: the owner pastes nothing in chat. We get the token through a one-time signed web page (`/connect/clover?t=…`, same pattern as `/signup`), until a Clover app with OAuth exists.

## Milestones

Each one ships alone with tests green (`pnpm typecheck && pnpm test && pnpm build`), and no existing kitchen assertion is edited.

- **M0. Prep.**
  - Commit `feat/ops-module` when Ashwin says so.
  - Fix `preppr.vybd.ai` (CNAME still on Railway; `deploy-render.md`).
  - Ashwin: answers to the questions above, and starts the Official Business Account request.
- **M1. Businesses.**
  - `businesses` table, `business_id` on `ops` tables, owners in the database, routing and the business picker.
  - `pnpm biz:add|list` to create a business and its owner from the CLI.
  - **Accept:** isolation tests with two businesses. A shift, member, list or event in A is invisible to and unchangeable by B, through every command and button. A phone in both picks one. Unknown senders get one reply.
- **M2. Shopping list.** Reader, table, commands, daily list.
  - **Accept:** reader tests (good lines, rejected lines), a retry adds nothing twice, and isolation holds.
- **M3. Groups.**
  - Recheck Meta's docs and webhook shape first.
  - Create a group per business through the API, store the invite link, map `group_id`, apply the quiet rules.
  - **Accept:** tests with recorded group webhook payloads; non-keyword chatter gets no reply. Build `TELL TEAM` first if the Official Business Account isn't approved.
- **M4. Shopify.**
  - Connections, sealed token, OAuth install link, sync job, mirror, commands.
  - **Accept:** sync tests against recorded API responses (pagination, retry, partial failure), sums checked against fixtures, and a token never appears in logs (a test greps for it).
- **M5. Clover.**
  - Same as M4: merchant token through the signed page, orders and inventory sync.
  - **Accept:** same tests.
- **M6. Deploy and pilot.**
  - New Neon database, new always-on Render service, Vybd number's webhook, templates approved once (`shift_*`, a daily summary template, all Utility).
  - `pnpm wa:check`. Onboard the three businesses one at a time, then two weeks of use with a weekly check-in.

Later, in this order: natural language (a model picks one known action with ids, code checks it, same preview), the brain, inventory from POS stock, and custom trackers (`ops.md` plan steps 3–5).

## Risks

- **Official Business Account refused or slow:** run 1:1 and `TELL TEAM`. Everything except groups still works.
- **8-person group cap:** bigger teams use 1:1. The group is for managers plus key staff.
- **One shared number:** a ban or quality drop hits all three businesses. Keep messages Utility, answer only when asked, and never message anyone who hasn't joined.
- **Clover terms for merchant-made tokens** may not allow production use by a third party. Check before M5; the fallback is a Clover app with OAuth (review needed).
- **Privacy:** group messages, staff numbers and shop sales are stored. Update the `/privacy` page and get a written OK from each owner before onboarding.

## Starting the next session

Open preppr on `feat/ops-module`, read `CLAUDE.md`, `docs/modules.md`, `docs/ops.md` and this file, then start M1. Nothing gets deployed, sent or committed without Ashwin's OK.
