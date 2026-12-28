# Becoming a Meta Tech Provider (WhatsApp)

Why: Meta only lets a business onboard an existing WhatsApp Business app number (coexistence) through **Embedded Signup**, run by a Tech Provider or a Solution Partner (BSP). Becoming a Tech Provider ourselves means direct Cloud API, no per-number fee, and the same path self-serve signup needs later (`deployment-plan.md` §5.2). The alternative is 360dialog's hosted signup (`360dialog.md`), which is already built and works today, for a monthly fee per number.

Status (2026-11-18): business verification approved; App Review draft in progress, waiting on API test calls (see "Progress" and "Where we are now" at the end of this file). Steps below are from Meta's pages read on 2026-11-14 (sources at the end). Meta's dashboards move often; if a menu item has moved, follow the current page.

## Instructions for the Claude Code session doing this

The user gives you Chrome (Claude in Chrome) logged into Facebook. You drive Meta's dashboards; the user does anything that is identity, legal or a secret.

**Start:**
1. Load the browser tools in one ToolSearch call (see the system prompt), call `tabs_context_mcp`, work in a new tab.
2. Read this whole file, then `docs/meta-setup.md` (how the current app was set up) and `docs/coexistence-setup.md` ("Onboarding the number").
3. Ask the user the **open decisions** below before clicking anything.
4. Keep a checklist in this file: tick steps under "Progress" as they finish, with the date. Commit only if the user asks.

**The user does, not you (stop and hand over):**
- Logging in, passwords, 2FA codes, security checkups.
- Accepting terms, platform policies, data-processing or legal attestations (read them the summary, let them click).
- Business verification identity: legal name, registration documents, ID uploads, phone/email/domain confirmation codes.
- Recording the App Review videos (screen recordings; you can't make video). Write them the exact script (step 4).
- Paying: adding cards.
- Anything that sends a message to a real customer or the kitchen owner.

**You can do:** navigate, read pages, fill non-legal settings (app name, icon upload from a file they give you, category, URLs, OAuth toggles, allowed domains, webhook fields), create the Embedded Signup configuration, draft App Review written explanations, and build the code (step 7).

**Never:**
- Put tokens, app secrets, config ids with secrets, or the user's personal details into this file, a commit, or a chat outside this session. Non-secret ids (app id, config id, WABA id, phone number id) can go in `.env.assistant`. Secrets (app secret, access tokens) go only into `.env.assistant` / Railway variables via `sh scripts/railway-push-env.sh`, never echoed.
- Delete or change the **existing** app, WABA, phone numbers, webhook or system user that production uses (`preppr-production.up.railway.app`, `WA_PROVIDER=meta`, test number). Production must keep working the whole time. Create new things beside them.
- Submit App Review or business verification without the user confirming the final screen.
- Trigger browser dialogs (see system prompt); if a page asks to confirm with a dialog, ask the user to click it.

If a page is stuck, errors twice, or asks for something not in this file, stop and ask.

## Open decisions (ask first)

1. **Whose business portfolio.** The Tech Provider is *us* (Preppr's business), not the kitchen. Today the kitchen owner owns the portfolio and app; we're admins (`meta-setup.md`). Options:
   - (a) **New portfolio for our business + new app** in it (clean; recommended). The kitchen's portfolio stays as the client.
   - (b) Use an existing portfolio of ours if the user already has one (check Business Settings for portfolios they own).
2. **Legal entity and website** for verification: which company name, address, phone, and a website on our own domain whose name matches. Verification fails on mismatches.
3. **Privacy policy URL.** The app has none yet. Either the user has one on the company site, or build `/privacy` in this app (short page: what we store: customer name, phone, address, orders, messages; why; retention; contact email; deletion requests). Needs the contact email from the user.
4. **App icon**: 1024×1024 PNG from the user.
5. **Domain for the signup page**: `preppr-production.up.railway.app` for now, or a custom domain.

## Steps

### 1. App with the WhatsApp use case
- In the chosen portfolio: developers.facebook.com → My Apps → Create app → use case **Connect with customers through WhatsApp** → link the portfolio.
- App Dashboard → Use cases → WhatsApp → Customize → **Tech Provider onboarding** (left menu). This page lists the steps. Choose **Onboard without a partner**.

### 2. Business verification
- From the Tech Provider onboarding page: **Start verification**. Needs business name, address, phone, email, website, and a way for Meta to contact us; documents if Meta can't find the business. (User fills; you can navigate.)
- App Review can't start until this is verified. No timeline published; expect days to a couple of weeks. Do steps 5–7 meanwhile.

### 3. App settings
App settings → Basic: app icon, privacy policy URL, category (e.g. Business and pages / Messaging). Also fill any other required field the dashboard flags (data deletion instructions URL, contact email) — the docs don't list them, the dashboard does.

### 4. App Review (after verification)
Request **Advanced access** for exactly two permissions; nothing else (extra permissions are a common rejection reason):

| Permission | Written explanation (draft, adjust) | Video (one per permission, no screenshots) |
|---|---|---|
| `whatsapp_business_messaging` | Preppr is an ordering assistant for home kitchens. It sends order confirmations, the daily menu and replies to customers on the kitchen's own WhatsApp number, on the kitchen's behalf. | Send a message to a test recipient and show it arriving in WhatsApp (phone or web). Accepted: the API Setup page's cURL send in the App Dashboard. |
| `whatsapp_business_management` | We read the kitchen's WhatsApp account and phone number after Embedded Signup, subscribe our webhook to it, and create the utility template `daily_order_open` for its daily menu message. | Create a message template, in our app or in WhatsApp Manager. |

Video script for the user (QuickTime → New Screen Recording, ~1 min each): show the App Dashboard with the app name visible → do the action → show the result (message on the phone / template in the list). Upload, then **Begin App Review** → submit. Drafts aren't reviewed. Average turnaround about 24 hours. If rejected, read the reason, fix only that, resubmit.

### 5. Facebook Login for Business (Embedded Signup config)
- Facebook Login for Business → Settings → Client OAuth settings: **Yes** for Client OAuth login, Web OAuth login, Enforce HTTPS, Embedded Browser OAuth Login, Use Strict Mode for redirect URIs, Login with the JavaScript SDK.
- Add the signup domain (HTTPS only) to **Allowed domains** and **Valid OAuth redirect URIs**.
- Configurations → Create from template → **WhatsApp Embedded Signup Configuration With 60 Expiration Token**. Tick only WhatsApp assets (no catalogs, pages, ads).
- Save the **configuration id** → `.env.assistant` as `ES_CONFIG_ID` (not secret). App id → `META_APP_ID`.

### 6. Webhooks
App Dashboard → WhatsApp → Configuration: callback `https://<domain>/webhooks/whatsapp`, verify token from `.env.assistant`. Subscribe fields: `messages`, `account_update`, `history`, `smb_app_state_sync`, `smb_message_echoes`. Verify token: the same `WA_VERIFY_TOKEN` production uses, so the GET check passes without changes. The new app's **app secret** goes into `.env.assistant` as `ES_APP_SECRET` (the user pastes it; never into chat). The server accepts webhook signatures from either `WA_APP_SECRET` or `ES_APP_SECRET`, so there's no secret swap on onboarding day, and uses `ES_APP_SECRET` for the signup code exchange.

### 7. Build the Embedded Signup page (code) — built 2026-11-14
Built in `src/core/signup/routes.ts` (tests: `test/signup.test.ts`). On when `META_APP_ID`, `ES_CONFIG_ID`, `PUBLIC_URL` and `ADMIN_SECRET` are set (plus `ES_APP_SECRET` for a separate app). Owner (or we, on a test kitchen) opens the kitchen page → **Connect WhatsApp (one time)** card → 12-hour `/signup?t=` link. `/signup` has its own CSP (nonce + `connect.facebook.net`, `*.facebook.com` frames); `/signup/complete` swaps the code (Graph `ES_GRAPH_VERSION`, default v27.0), calls `subscribed_apps`, stores ids in kv `signup:<phone_number_id>` with the business token **sealed** (AES-GCM, key from `ADMIN_SECRET`), and messages the owner. `pnpm wa:signup:env --file .env.assistant [phone_number_id]` writes `WA_TOKEN`, `WA_WABA_ID`, `WA_PHONE_NUMBER_ID` into the env file without printing the token, then `sh scripts/railway-push-env.sh` on onboarding day.

Original notes (still the reference):
Can start before App Review: anyone with a role on the app (App roles → Roles) can run it with standard access.
- Route on the kitchen side, e.g. `GET /admin/connect` (owner-only, behind the kitchen cookie). Loads `https://connect.facebook.net/en_US/sdk.js` — needs its own CSP (script-src for that host, frame-src/connect-src facebook.com); keep the rest of the app's strict CSP unchanged.
- `FB.init({ appId, version: '<latest Graph version, v27.0 when read>' })`, then `FB.login(cb, { config_id, response_type: 'code', override_default_response_type: true, extras: { setup: {} } })`. **Embedded Signup v5: coexistence ("connect existing WhatsApp Business app") is on by default**; no `featureType` needed. (v2/v3 were turned off 2026-10-15.)
- Listen for `window` `message` events from a `facebook.com` origin with `type: 'WA_EMBEDDED_SIGNUP'`: `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` (coexistence) gives `waba_id` and `phone_number_id`; `CANCEL` gives `current_step`; `ERROR` gives a message. Closing the popup on the last screen counts as done.
- POST the `code` to the server **immediately** (it lives 30 seconds): exchange for a business token (`/oauth/access_token` with app id + secret), then `POST /<waba_id>/subscribed_apps`. Coexistence numbers skip `/register`.
- Single kitchen today: show the ids and store the token as a secret (Railway variable), not in the DB in plain text. Multi-tenant storage is Stage 3.
- Tests with fakes like the rest (`test/helpers.ts`); never call Meta from tests.

### 8. Onboarding day (with the kitchen owner)
Checklist in `coexistence-setup.md` "Before onboarding" / "Onboarding day". Key points: WhatsApp Business **2.24.17+**, companion devices (WhatsApp Web/desktop) get unlinked, **within 24 h** run `pnpm wa:sync` (contacts and history, once each), owner adds a card in WhatsApp Manager. Coexistence numbers are fixed at 20 messages/second.

## Progress

- [x] Open decisions answered (2026-11-16): (a) new portfolio + new app; `/privacy` built in this app (`src/core/signup/privacy.ts`, `/data-deletion` redirects to its deletion section; set `PRIVACY_EMAIL`); domain `preppr-production.up.railway.app`; user enters legal entity + website on the verification form.
- [x] 1. App created, Tech Provider onboarding page open (by 2026-11-18)
- [x] 2. Business verification approved (2026-11-18)
- [x] 3. App settings complete (2026-11-18): icon `docs/assets/preppr-icon-1024.png`, privacy + deletion URLs (Railway domain for now), category, contact `hello@vybd.ai`. Meta's "ineligible for submission" banner gone.
- [ ] 4. App Review submitted / approved. Draft: Verification ✓, App settings ✓; Allowed usage descriptions written for both permissions (2026-11-18); still missing per permission: video, **API test call (0 of 1)**, agree checkbox. Data handling and Reviewer instructions: see "Where we are now".
- [x] 5. Embedded Signup configuration created (config id = `ES_CONFIG_ID`); Login for Business toggles on; redirect URI + allowed domain list both Railway and `preppr.vybd.ai` (2026-11-18).
- [ ] 6. Webhooks subscribed (not checked yet on the new app). `ES_APP_SECRET` still empty in `.env.assistant`.
- [x] 7a. Signup page built, tested with fakes (2026-11-14)
- [ ] 7b. Signup page tested for real by an app tester (needs steps 1, 5, 6, deploy, and a test WhatsApp Business app number, not the kitchen's)
- [ ] 8. Kitchen onboarded

### Where we are now (update as things move)

Meta app **Preppr**, id `1527749205839302`, portfolio of StableCoupons Inc. (business id `1472976701368384`). App Review draft: Review → App Review (submission `1527749875839235`).

| Item | State | Who |
|---|---|---|
| Domain `preppr.vybd.ai` | live 2026-11-24 (`/healthz` `/privacy` 200, `/data-deletion` 302) | done |
| After DNS works | App settings swapped 2026-11-24: app domain `preppr.vybd.ai` added (Railway kept), privacy `https://preppr.vybd.ai/privacy`, deletion `https://preppr.vybd.ai/data-deletion`, **Website platform** site URL `https://preppr.vybd.ai/` (Reviewer instructions need a platform). `PUBLIC_URL=https://preppr.vybd.ai` set in Railway (2026-11-25); URLs swapped in `CLAUDE.md`, `docs/README.md`, `docs/current-system.md`, `docs/owner-assistant.md` (2026-11-26) | done |
| Home page `/` + `/signup` info page | live 2026-11-26 (`/` and `/signup` without `?t=` return 200) | done |
| Database moved to new Neon project | 2026-11-25 deploy failed: old Neon project `preppr` over Free compute quota (code 53000), site down. 2026-11-26: Railway `DATABASE_URL` = new project `vybd` (`weathered-grass-18825116`, branch `production`, direct URL); `/readyz` db ok, `/privacy` 200. Old data not copied | done |
| `/privacy` | live, names StableCoupons Inc. (`PRIVACY_OPERATOR`), contact `hello@vybd.ai` | done |
| Video 1 + messaging API call | recorded 2026-11-23 (API Setup send → arrives on phone; that send is the `whatsapp_business_messaging` test call) | done |
| Video 2 | recorded 2026-11-23: `daily_order_open` created in WhatsApp Manager on the test WABA. Meta's "Category does not match" dialog recommended Marketing; submitted as Marketing. Fine for App Review (test account only), but see the template note below | done |
| Management API call | done (GET `<test WABA id>/message_templates` in Graph API Explorer) | done |
| API calls registered | both green in Allowed usage (checked 2026-11-24) | done |
| Upload videos + tick agree boxes | each permission's "Get started" dialog in Allowed usage; also `public_profile` (agree box only, added by Meta to the draft) | user |
| Data handling | filled (processors Sentry, Groq, Neon, Railway; StableCoupons Inc., USA; national security "No"; "None of the above"); green 2026-11-24 | done (user re-read) |
| Reviewer instructions | filled 2026-11-24 (text below, adjusted: video 2 = WhatsApp Manager; Facebook Login = Yes, for Embedded Signup only). Shows "Needs your review" until Allowed usage is complete | done |
| Submit | final "Submit for review" | user |
| `ES_APP_SECRET` | in Railway, pushed 2026-11-25 | done |
| Webhooks on new app | `/webhooks/whatsapp`, same verify token, fields `messages`, `account_update`, `history`, `smb_app_state_sync`, `smb_message_echoes` (unblocked: `ES_APP_SECRET` set) | Claude |

### Railway + coexistence test (2026-12-21, in progress)

Testing coexistence on a **spare** WhatsApp Business app number (not the kitchen's) through our own `/signup`, before App Review.

Done:
- Railway service `preppr` runs `main` with `.env.railway` (made from `.env.render`): `PUBLIC_URL=https://preppr.vybd.ai`, `WA_APP_SECRET` = the `Preppr` app's secret (same as `ES_APP_SECRET`), `WA_WABA_ID` replaces the misspelt `MESSAGING_ACOUND_ID` (deleted from Railway), `BOT_MODE=shadow`, `WA_COEXISTENCE=1`. Startup log: `modules=["kitchen"]`, `mode="shadow"`.
- Meta app webhook moved from Render to `https://preppr.vybd.ai/webhooks/whatsapp` and verified; fields now include `smb_message_echoes`, `history`, `smb_app_state_sync`.
- Render `preppr-kitchen` suspended (shared the same Neon database; two workers would compete).
- Database rows exported to `~/preppr-backups/preppr-2026-12-21-before-railway.json` (local `pg_dump` 17 can't dump the Postgres 18 server).
- Signup page fixed for Embedded Signup v5: `extras.version: "v5"` (without it Meta runs v4, which hides the existing-Business-app option), reads `messaging_account_ids` as well as `waba_id`, and looks up the phone number id on the account when Meta doesn't send it. Tests in `test/signup.test.ts`.

Placeholders still in `.env.railway` and on Railway: `WA_PHONE_NUMBER_ID` and `BOT_NUMBER` are old test-number values, `WA_WABA_ID` is unset, and `LLM_API_KEY` is the expired Groq key (401). Strict parsers work without it.

Next:
1. Make a fresh 12-hour signup link (`signSignupToken(ADMIN_SECRET, <owner number>, now)` from `src/core/signup/routes.ts`, run with `node --env-file=.env.railway --import tsx`); keep it out of chat. The user opens it and connects the spare number: type the number in, don't pick from the list. The spare number must not be in `OWNER_NUMBERS`.
2. On success: `ENV_FILE=.env.railway pnpm wa:signup:env --file .env.railway`, set `BOT_NUMBER` to the spare number, push env, `railway up --service preppr`.
3. **Within 24 h of signup:** contacts + history. Signup now requests both itself; `ENV_FILE=.env.railway pnpm wa:sync` retries. 2026-12-28: the spare number connected (Ref `Yrd4CV9Q5ukW`, token saved, env pushed), but `wa:sync` was refused: Meta counted 24 h from the failed 2026-12-23 attempt.
4. Coexistence smoke test (`coexistence-setup.md`), then `BOT_MODE=live`.
5. User: new Groq key into `.env.railway`, push, deploy. Confirm Hobby is on workspace "tfn tech's Projects". Check Neon compute usage (free plan; the bot polls).
6. If signup fails with 2655111 / 3441107 / 3441126 (partner app not set up for Business app numbers), App Review must be approved first; else 360dialog (`360dialog.md`).

#### Tracing a signup (added 2026-12-23)

First attempt (2026-12-23 15:25 UTC, spare number): Meta finished (webhooks `PARTNER_ADDED`, `PARTNER_APP_INSTALLED` for WABA `2216667919203769`), the page showed nothing useful, and `/signup/complete` was never called, so no token was saved. There was no logging to say why. Now:

- The page reports every step to `POST /signup/event` (SDK loaded, Connect tapped, login result with/without code, each Meta `WA_EMBEDDED_SIGNUP` message with its event, step and error, the post and its answer, JS errors, page closed early). Never the code or a token. Each page load is one attempt with a **Ref** shown on the page and in every error message.
- The server records its own steps on the same attempt (`exchange_ok`, `waba_from_token`, `subscribe_ok`, `saved`, or `failed` with the step, Graph code/subcode and `fbtrace_id`) and logs each as `signup step`.
- If the login code arrives but Meta's finish message doesn't (8 s), the page posts the code alone and the server reads the WABA from the token (`debug_token` granular scopes).
- A failed signup goes to `OPERATOR_NUMBERS` (alert `signup_failed`). Meta's `account_update` webhooks are stored; if Meta shared a WABA but no token was saved within 10 minutes, the watchdog alerts `signup_incomplete`. Account trouble (`PARTNER_REMOVED`, `ACCOUNT_VIOLATION`, ...) alerts right away.
- `ENV_FILE=.env.railway pnpm wa:signup:status [ref]` prints the attempts, Meta's events and finished signups (ids only).

For each business: make the link, have them open it, then watch `railway logs --service preppr | grep "signup step"` or run `wa:signup:status`. A Ref in a screenshot is enough to find the attempt.

#### Template category (open, not blocking App Review)

2026-11-23: WhatsApp Manager flagged the `daily_order_open` wording ("ordering ... is open ... see today's menu") as Marketing, not Utility. Utility must be about an existing order or account. Marketing templates are blocked to US numbers, so the menu push outside the 24 h window won't reach US customers as worded. Before onboarding the kitchen: try account-style wording (customer opted in to daily order reminders, no "menu"), or accept in-window menu only + the WhatsApp Status fallback (`coexistence-setup.md`).

#### Data handling: draft answers (user confirms; these are legal attestations)

The form must be complete before "Next" opens Reviewer instructions.

1. **Data processors with access to Platform Data?** Yes. Railway (app hosting), Neon (Postgres database), Groq (language model that reads customer order messages to understand them). Add Sentry or Google if `SENTRY_DSN` / `SHEET_ID` get set later; Sentry never receives message text.
2. **Responsible entity:** StableCoupons Inc. **Country:** the country StableCoupons is registered in (the same as on business verification).
3. **National security requests in the past 12 months?** "No", if true.
4. **Policies for requests from public authorities:** tick only what StableCoupons actually does. "None of the above" is an acceptable answer and does not block approval on its own.

#### Reviewer instructions: draft (Claude fills it once Data handling is done)

> Preppr is a WhatsApp ordering assistant for small home kitchens. There is no consumer login: kitchens connect their own WhatsApp Business number through Embedded Signup, and customers order by chatting with that number on WhatsApp.
> The attached videos show the two permissions in use from this app: (1) whatsapp_business_messaging: a message sent from the app to a WhatsApp number and received on the phone; (2) whatsapp_business_management: creating the template daily_order_open in WhatsApp Manager on our test WABA.
> After approval, a kitchen owner opens our signup page (https://preppr.vybd.ai/signup, reached from their kitchen page), completes Embedded Signup, and we subscribe our webhook to their WhatsApp Business Account. Privacy policy: https://preppr.vybd.ai/privacy. Contact: hello@vybd.ai.

## Sources
- [Become a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers)
- [App Review for Tech Providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/app-review)
- [Embedded Signup implementation](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation.md)
- [Onboard WhatsApp Business app users (coexistence)](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users.md)
