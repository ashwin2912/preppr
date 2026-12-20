# Preppr: what it is and how to put a business on it

Read this first. It covers what the system does, how several businesses share it, and the steps to launch one. Written 2026-12-19.

**Setting up a separate copy for one business? Follow [deploy-new-business.md](deploy-new-business.md).** That is how we deploy for now. The steps further down are for the later option, one service shared by several businesses.

## In one minute

Preppr connects a business's WhatsApp number to software. A message comes in, preppr stores it, the right **module** handles it, and the reply goes out.

```mermaid
flowchart LR
  P[Customer or staff<br/>on WhatsApp] --> M[Meta]
  M -- webhook --> H[Preppr: one service]
  H -- "by phone number" --> A[Business A<br/>own database + settings]
  H --> B[Business B<br/>own database + settings]
  A --> K[Modules: kitchen,<br/>ops, shopify]
  B -- signed HTTP --> BR[Its brain]
```

With the shared setup, you deploy preppr **once**. Adding a business means adding an entry with its settings, not another deployment. Businesses share the code and the server. They don't share data, numbers, tokens or on/off switches.

## What's inside

| Part | What it does | Who it's for |
|---|---|---|
| Core | Receives and sends WhatsApp messages, retries, opt-outs, the 24-hour rule, `BOT OFF` | Everyone, always on |
| Host | Runs several businesses in one service | You, the operator |
| `brain` | Passes customer questions to an outside AI service and sends back its answer | A business that wants questions answered |
| `kitchen` | Menus, orders in chat, payments, delivery routes, owner's web page | Food businesses taking daily orders |
| `ops` | Team list, shifts, reminders | A business with staff on shifts |
| `shopify` | Tells staff about new Shopify orders | Shopify stores |

A module turns on when its settings are filled in. They can be combined. With `kitchen` and `brain` together, the kitchen takes orders and the brain gets only the questions the kitchen can't answer.

Also in the repo, and not needed for a launch: a Mac tool that reads orders from an iPhone backup, and 360dialog as an alternative to connecting with Meta directly.

## What's true today

- **Running:** one kitchen, on Render's free plan, as a single business. It receives WhatsApp messages on Meta's test number, but its replies fail until the access token on Render is replaced (2026-12-19). `preppr.vybd.ai` still points at the old host.
- **Built and tested, never run live:** the multi-business host, `brain`, `ops`, `shopify`.
- **No brain exists for customers yet.** Today's `vyb-harness` assistants are private to their owner and must not answer customers.

## The shared setup, for later

**One always-on service for all businesses, one database each, and each business's own WhatsApp number through its own Meta app.**

| Choice | Why |
|---|---|
| One service, not one per business | One thing to pay for, update and watch. The limit is that a crash affects everyone until it restarts |
| A new Render service | The running kitchen stays untouched. Move it over last |
| Paid Render plan (Starter) | Free services sleep after 15 minutes, and queued messages stop with them |
| One Neon project, one database per business | Databases on one Neon branch share its compute, so three cost about the same as one |
| Each business's own Meta app, for now | Connecting other businesses through our app needs Meta's App Review, which isn't finished. Until then each app sends webhooks to its own address |

**Cost, for all businesses together:** about **$26 a month**. Render Starter is $7. Neon is about $19: preppr checks its queue constantly, so the database never sleeps (0.25 CU × 730 hours × $0.106). That is above Neon's free allowance of 100 CU-hours. Meta's message fees and the brain's model costs are extra. Prices checked 2026-12-19.

**One database trade-off:** Neon restores a whole branch, so it would roll back every business. To restore one, create a branch from the earlier time and copy only that business's database out of it.

## Part 1: set up the service (once)

1. **Databases.** Put Neon on the Launch plan. Create `preppr_control` and one database per business. Use direct (unpooled) URLs.
2. **Domain.** Pick one, e.g. `wa.vybd.ai`. In Render add both `wa.vybd.ai` and `*.wa.vybd.ai`, then add the DNS records Render shows. A wildcard needs its parent domain on Render too. Render's Hobby workspace includes 2 custom domains.
3. **Service.** New Render web service from `main`, Docker, Starter plan, health check `/healthz`, auto-deploy off.
4. **Settings.** `CONTROL_DATABASE_URL`, `SECRETS_KEY`, `HOST_DOMAIN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, `OPERATOR_NUMBERS`, `PRIVACY_EMAIL`, `SENTRY_DSN`.
   **Save `SECRETS_KEY` in a password manager.** If it's lost, every business's saved secrets have to be entered again.
5. **Deploy and check.** `https://wa.vybd.ai/health` should say `"ok":true,"running":0`.
6. **Monitor.** Point an uptime monitor at `/health`, which fails if any business is down.

## Part 2: add a business (each time)

**Collect first:**

- Name, time zone, and the owner's personal WhatsApp number
- A WhatsApp number for the bot. A new one is simplest; the number in their WhatsApp Business app also works in theory (coexistence), but we have never tried it live
- Which modules they want
- For `brain`: the brain's address, and public facts only (hours, prices, policies)
- For `shopify`: the store address, its webhook secret, and staff numbers

**Then:**

1. **Meta.** In the business's own Meta account, create an app with WhatsApp and add the number. Make a permanent system-user token. Note the phone number ID, the WhatsApp account ID and the app secret. Details: [meta-setup.md](meta-setup.md).
2. **Add it.** It starts paused, in `shadow` (reads messages, sends customers nothing).

   ```sh
   pnpm biz add acme "Acme Candles"
   pnpm biz set acme BOT_NUMBER=+1... WA_PHONE_NUMBER_ID=... WA_WABA_ID=... TZ=America/New_York
   pnpm biz secret acme DATABASE_URL       # asks for the value; it is never shown
   pnpm biz secret acme WA_TOKEN
   pnpm biz secret acme WA_APP_SECRET      # from their own Meta app
   ```

3. **Turn on modules** by filling in their settings:

   | Module | `pnpm biz set` | `pnpm biz secret` |
   |---|---|---|
   | `brain` | `BRAIN_URL`, `BRAIN_OWNER_NUMBERS` | `BRAIN_SECRET` |
   | `kitchen` | `OWNER_NUMBERS`, `AREAS`, `KITCHEN_NAME` | |
   | `ops` | `OPS_OWNER_NUMBERS` | |
   | `shopify` | `SHOPIFY_SHOP`, `STORE_NAME`, `STORE_NUMBERS` | `SHOPIFY_WEBHOOK_SECRET` |

4. **Start it.** `pnpm biz activate acme`. The service picks it up within 30 seconds.
5. **Connect the webhook.** In their Meta app use `https://acme.wa.vybd.ai/webhooks/whatsapp` and the shared `WA_VERIFY_TOKEN`, subscribe to `messages`, and subscribe the app to their WhatsApp account.
6. **Check.** `pnpm biz check acme`, then `https://acme.wa.vybd.ai/health`.
7. **Templates,** only for modules that message people who haven't written in 24 hours: `pnpm biz run acme scripts/wa-templates-sync.ts`, then wait for Meta's approval.
8. **Try it in shadow.** Send real questions from your phone and read what it would have said. With `kitchen`, the owner sends `REVIEW`. With `brain` alone there is no screen for this yet: look at the `suppressed` rows in that business's `outbox` table.
9. **Go live.** `pnpm biz set acme BOT_MODE=live`, with the owner watching the first day.

## If something goes wrong

| Problem | Do this |
|---|---|
| Wrong replies | The owner texts `BOT OFF` (`kitchen` and `brain`) |
| Stop one business completely | `pnpm biz pause acme`. Messages are held and handled if it's back within 24 hours |
| `/health` shows `failed: 1` | Find `business_down` in the logs; it names the business. The others keep running |
| Brain is down | Customers get a short apology and the owner gets their message |

## Which business first

| | `shopify` alerts | `brain` answers | `kitchen` orders |
|---|---|---|---|
| Who gets messages | Staff only | Customers | Customers |
| If it goes wrong | A missed alert | A wrong answer to a customer | A wrong order |
| Still missing | Store's WhatsApp number and Shopify secret | A customer-safe brain | Test day, move from the current service |

**Start with `shopify` for Keshida Layone.** It only messages staff, needs no AI, and its setup is already half done ([shopify-deploy.md](shopify-deploy.md)). It proves the host, domain and number setup at the lowest risk. Then add a `brain` business, and the kitchen last.

## One service, or one per business?

**Decided 2026-12-19: one service per business for now, starting with one.** A service with no `CONTROL_DATABASE_URL` runs a single business from its own environment, which is how the kitchen on Render runs. Parts 1 and 2 above are for the shared service, when we get there.

| | One service for all | A service for each |
|---|---|---|
| Monthly cost, 3 businesses | About $26 | About $40: 3 × $7, plus the same $19 database |
| Updating | Deploy once | Deploy 3 times, and versions can drift apart |
| Adding a business | Add an entry, no deployment | New service, settings, domain and monitor |
| Data, numbers, tokens | Separate | Separate |
| A crash or bad release | Everyone, until it restarts | Only that business |
| A very busy business | Can slow the others | Can't |

Give a business its own service when it's big enough to need its own capacity or update schedule, or when its contract asks for it. The code is the same, and its data is already in its own database, so moving out later means changing where it runs, not what it is.

## More detail

- [deploy-new-business.md](deploy-new-business.md): one business on its own service
- [local.md](local.md): run all of this on your own computer
- [multi-business.md](multi-business.md): host settings, health, limits
- [brain-contract.md](brain-contract.md): what a brain must accept and return
- [modules.md](modules.md): how modules work, adding one
- [ops.md](ops.md), [shopify-alerts.md](shopify-alerts.md), [owner-assistant.md](owner-assistant.md): each module in use
- [deploy-render.md](deploy-render.md): the kitchen's current deployment

Sources for prices and limits: [Render hosting prices](https://render.com/hosting/nodejs), [Render custom domains](https://render.com/docs/custom-domains), [Neon plans](https://neon.com/docs/introduction/plans).
