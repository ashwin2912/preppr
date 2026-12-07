# Shopify new-order alerts

When a shopper orders from a Shopify store, the store's staff get a WhatsApp message. Built 2026-12-03, **not deployed**, and not yet tried with a real store.

One store per copy of the app. The message has the order number, items and total. It never has the shopper's name, phone or address, and the full order is not saved.

## Settings

| Setting | What to put |
|---|---|
| `SHOPIFY_SHOP` | `name.myshopify.com` |
| `SHOPIFY_WEBHOOK_SECRET` | Signing secret from Shopify. Never paste it in chat. |
| `STORE_NAME` | Name shown in messages |
| `STORE_NUMBERS` | Staff phones, comma-separated, like `+12015550100` |
| `STORE_TEMPLATE` | `store_new_order`, but only after Meta approves it. Optional. |

Fill in the first four to turn alerts on. Leave them all empty to keep alerts off.

## Test on Meta's test number

1. In Meta > WhatsApp > API Setup, add the staff phone. The limit is 5 phones, shared with the kitchen testers.
2. In Shopify > Settings > Notifications > Webhooks, add "Order creation", format JSON, URL `https://preppr.vybd.ai/webhooks/shopify`.
3. Put the settings in `.env.assistant`. Run `sh scripts/railway-push-env.sh`, then `railway up`.
4. Staff agree to alerts, then message the test number.
5. Place a test order.

Shopify's "Send test notification" button may reuse one fake order number. If so, only the first press sends a message. Use a test order instead.

## Good to know

- **24-hour rule:** staff must have messaged the number in the last 24 hours. After that, only an approved template can be sent. With no template, the alert is skipped and we get an error alert. Shopify's order emails are the backup.
- **Create the template:** run `pnpm wa:templates:sync` with the settings filled in. It also creates the kitchen's template if that is missing.
- **STOP / START:** staff can turn alerts off and on.
- **BOT OFF** (kitchen) does not stop store alerts.
- **A kitchen owner's phone in `STORE_NUMBERS`** gets alerts but stays an owner, so STOP does not work for it.
- **A kitchen tester's phone in `STORE_NUMBERS`** can no longer order from the kitchen on this number.

## Go live, for each store

1. Connect the store's number. Either by hand (the store's own Meta account and app, no wait for our App Review), or through `/signup` (needs App Review, see `tech-provider.md`).
2. The store completes any Meta checks, gets its display name approved, and adds a payment card.
3. Get `store_new_order` approved on that store's account as "utility".
4. Get each staff member's OK. Publish the updated `/privacy` page.
5. Run a separate copy with its own database and secrets and `MODULES=shopify` (runbook: [`shopify-deploy.md`](shopify-deploy.md)). Shopper messages to that number get no reply, and no kitchen routes or jobs run.
6. Check Meta's current message price, then place one real order.
