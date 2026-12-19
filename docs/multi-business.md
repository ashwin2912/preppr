# Several businesses on one service

One service runs many businesses. Each has its own WhatsApp number, database, settings, modules and worker. Built 2026-12-19; **not deployed**, tested with fakes and a local Postgres only.

```
Meta app (one webhook URL) ─► host ── phone_number_id ─► business A: own database, settings, modules, worker
                                                     ├─► business B
                                                     └─► business C ── signed HTTP ─► its brain
```

On when `CONTROL_DATABASE_URL` is set. Without it the service runs one business from its environment, as before.

## Why a database per business

Kitchen tables are keyed by phone, date and dish name. Separate databases need no change to them, every module works for every business, and a forgotten filter can't show one business another's data. The cost is a worker loop and up to 4 database connections each: fine for tens of businesses; think again at around 30.

## Host settings

| Variable | What |
|---|---|
| `CONTROL_DATABASE_URL` | Its own database, not a business's |
| `SECRETS_KEY` | 32+ random characters. Seals every business's secrets. **Keep a copy: without it they can't be opened** |
| `HOST_DOMAIN` | e.g. `wa.example.com`. Needs DNS and TLS for it and for `*.wa.example.com` |
| `WA_APP_SECRET`, `WA_VERIFY_TOKEN` | The shared Meta app |
| `ES_APP_SECRET`, `SENTRY_DSN`, `OPERATOR_NUMBERS`, `PRIVACY_*`, `LLM_*` / `ANTHROPIC_*` | Optional, shared with businesses that don't set their own |

A business that sets any model setting gets none of the host's, so our key never goes to their provider. The same holds for the two app secrets.

## Adding a business

```sh
pnpm biz add acme "Acme Candles"            # paused, BOT_MODE=shadow
pnpm biz set acme BOT_NUMBER=+1... WA_PHONE_NUMBER_ID=... WA_WABA_ID=... TZ=America/New_York
pnpm biz set acme BRAIN_URL=https://... BRAIN_OWNER_NUMBERS=+1...
pnpm biz secret acme DATABASE_URL           # asks for the value, or reads it from < file
pnpm biz secret acme WA_TOKEN
pnpm biz secret acme BRAIN_SECRET
pnpm biz run acme scripts/wa-templates-sync.ts   # if its modules send templates
pnpm biz activate acme                      # checks the settings first
pnpm biz check acme
```

Set `BOT_MODE=live` once the shadow replies look right. The running host picks up changes within 30 seconds by restarting that business only. `pnpm biz list`, `show` and `pause` do what they say; secret values are never printed.

A setting name the CLI doesn't know is refused, so a typo in `BOT_MODE` can't put a business live. New settings go in `src/host/settings.ts`.

## Webhooks and pages

- Point the Meta app at `https://<HOST_DOMAIN>/webhooks/whatsapp`. One delivery can cover several numbers; it's split and each part goes to its business.
- A business with its own Meta app (`WA_APP_SECRET` set) or 360dialog uses `https://<slug>.<HOST_DOMAIN>/webhooks/whatsapp`.
- `/admin`, `/order`, `/jobs/cutoff`, `/webhooks/shopify` and `/v1/messages` are on `<slug>.<HOST_DOMAIN>`, or on `PUBLIC_URL` when the business has its own domain.
- **Held webhooks:** messages for a paused or broken business, or for a number nobody has, are kept in `held_webhooks`. Those under 24 hours old are handled when the business runs; older ones stay for a person. An unknown number also alerts (`webhook_unknown_number`).

## Health

- `https://<HOST_DOMAIN>/health`: counts of running and failed businesses and held webhooks. 503 if any failed. Point the uptime monitor here.
- `https://<HOST_DOMAIN>/healthz`: the process is up. Use this for the platform's own check, so one bad business doesn't restart everyone.
- `https://<slug>.<HOST_DOMAIN>/health`: that business's queues and mode.
- Every log line and Sentry event carries `business`. `business_down` means one didn't start; the host retries every 30 seconds.

## Known limits

- One process: a crash stops everyone until it restarts. Queued work is in Postgres.
- Changing `SECRETS_KEY` means saving every secret again. There is no rotate command.
- `/signup` stores its result in the business's own database; moving the token into the control database is by hand.
- An account-level Meta event (no phone number id) is held when two businesses share a WhatsApp Business account.

## Before the first deploy

Check Neon's database and connection limits and Render's wildcard domains on the plans we use, and that a real Meta delivery carries `metadata.phone_number_id` for echoes, history and contact sync.
