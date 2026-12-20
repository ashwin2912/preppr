# Deploy preppr for a new business

For someone setting up their own copy: one business, one service, its own database, its own WhatsApp number. You don't need access to any existing deployment, and nothing you do here affects one.

Background on what the system does: [start-here.md](start-here.md).

## What you need

- Accounts you control: [Meta for Developers](https://developers.facebook.com), [Render](https://render.com), [Neon](https://neon.com)
- Node 20.12 or newer, and pnpm
- From the business: name, time zone, the owner's personal WhatsApp number, which modules they want
- For `kitchen`: a model API key. For `shopify`: the store address and its webhook secret. For `brain`: its URL and secret

**Use new values for everything.** Don't reuse another business's database, token or secrets.

## 1. Get the code

```sh
git clone https://github.com/ashwin2912/preppr.git && cd preppr
corepack enable
pnpm install
pnpm test
cp deploy/business.env.example .env.acme      # use the business's name; git ignores .env.*
```

Deploy from `main`. Fork it only if this business needs different code; otherwise settings are enough.

## 2. Database

Create a Neon project in a region close to the service. Put its **direct** (unpooled) URL in `DATABASE_URL`. Tables are created on first start.

## 3. Meta app, with the test number first

Follow [meta-setup.md](meta-setup.md) steps 1 to 4 and 7, then fill in:

| Setting | Where |
|---|---|
| `WA_PHONE_NUMBER_ID`, `WA_WABA_ID`, `BOT_NUMBER` | WhatsApp > API Setup |
| `WA_APP_SECRET` | App settings > Basic |
| `WA_TOKEN` | System user token, expiry "Never", with `whatsapp_business_messaging` and `whatsapp_business_management`. Make it for **this** app |

Meta's test number only talks to 5 phones you add to its recipient list. Include the owner's.

## 4. Finish the settings

Create `WA_VERIFY_TOKEN`, `JOB_SECRET` and `ADMIN_SECRET` by running `openssl rand -hex 32` three times. Fill in the block of each module you want. Leave the rest commented out.

## 5. Service on Render

1. New > Web Service, and pick the repo (or paste its public URL).
2. Language Docker, branch `main`, region near the database, health check path `/healthz`, auto-deploy off.
3. Use the **Starter** plan for real customers. Free works for a first test, but it sleeps after 15 minutes: the first reply is slow, and queued work stops while it sleeps.
4. Environment > Add from .env: paste `.env.acme`. Set `PUBLIC_URL` to the address Render gives you, like `https://acme.onrender.com`.
5. Deploy. The log should show `listening` with your modules, and `<PUBLIC_URL>/health` should say `"ok":true`.

Don't use `render.yaml` for this: it describes an existing kitchen's service. Any host that runs a Docker container all the time also works; the app listens on `PORT`.

## 6. Connect the webhook

1. Meta app > WhatsApp > Configuration. Callback URL `<PUBLIC_URL>/webhooks/whatsapp`, verify token = `WA_VERIFY_TOKEN`. Verify and save, then subscribe to the `messages` field.
2. Connect the app to the WhatsApp account. Without this, Meta accepts the webhook but never delivers messages:

   ```sh
   node --env-file=.env.acme -e 'fetch(`https://graph.facebook.com/v23.0/${process.env.WA_WABA_ID}/subscribed_apps`, { method: "POST", headers: { Authorization: `Bearer ${process.env.WA_TOKEN}` } }).then((r) => r.text()).then(console.log)'
   ```

   It should print `{"success":true}`.

## 7. Test

```sh
ENV_FILE=.env.acme pnpm wa:check
```

`last inbound event` fails until the first message arrives. A `template` line fails until you create that template, which is only needed to message people who haven't written in the last 24 hours.

Then, from the owner's phone, message the bot: `HELP` for `kitchen` or `ops`. Set `BOT_MODE=live` on Render, redeploy, and test as a customer from another phone on the recipient list. With `brain` or `shopify` alone, test what that module does: ask a question, or place a test order.

| Problem | Likely cause |
|---|---|
| Nothing arrives; `/health` shows `lastInboundAt: null` | Step 6: `messages` field or the account connection |
| Log says `webhook rejected: bad signature or secret` | `WA_APP_SECRET` is from a different app |
| Message arrives, no reply, log shows `Graph API 401` | `WA_TOKEN` on the host is wrong or expired. `wa:check` tests your local file, not the host's copy |
| Customers get no reply, the owner does | `BOT_MODE` is still `shadow`, or the owner sent `BOT OFF` |
| Service won't start: `No module is on` | No module block is filled in |

## 8. Go live with a real number

1. Add the business's number to the app and register it: [meta-setup.md](meta-setup.md) steps 8 and 9. A number that has never been on WhatsApp is simplest. Connecting the number from their WhatsApp Business app ([coexistence-setup.md](coexistence-setup.md)) is built but hasn't been tried live.
2. If the new number is under a different WhatsApp account, change `WA_WABA_ID` and repeat step 6.2.
3. Change `WA_PHONE_NUMBER_ID` and `BOT_NUMBER` on Render. Set `BOT_MODE=shadow` for the first day if you want to watch before it answers.
4. Read `<PUBLIC_URL>/privacy` as a customer would. Meta needs this address to switch the app to Live mode. Its wording covers all modules on one page, so check it fits this business.
5. Use an always-on plan for Render, and check Neon's compute allowance: preppr polls its queue, so the database never sleeps, which uses more than Neon's free plan includes.
6. Point an uptime monitor at `/health`.

## Updating later

Read the changes on `main`, then Manual Deploy on Render. Database changes run at start. Each business's service updates separately.

## Where to go next

`kitchen`: [owner-setup.md](owner-setup.md), [owner-assistant.md](owner-assistant.md). `shopify`: [shopify-alerts.md](shopify-alerts.md). `ops`: [ops.md](ops.md). `brain`: [brain-contract.md](brain-contract.md). Trouble in production: [runbook.md](runbook.md).
