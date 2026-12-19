# Kitchen on Render (free)

Moved from Railway on 2026-12-08 (Railway trial expired). Same Docker image, same Neon database, same settings.

## Setup

1. **Service.** Render dashboard > New > Blueprint, pick the GitHub repo. `render.yaml` creates `preppr-kitchen` (Docker, free plan, Ohio, next to Neon `us-east-2`).
2. **Settings.** Live setup: an Environment Group (`evg-dcco37u1egvs738q6jrg`) linked to the service (Service > Environment > Link Environment Group); the Render MCP can't list group variables, so check the startup log instead. Alternative: Service > Environment > "Add from .env". Either way, paste the contents of `.env.render` (gitignored; exported from Railway with `railway variables --service preppr --kv`, minus `RAILWAY_*`). Never paste it in chat. Change `PUBLIC_URL` only if the domain changes.
3. **Deploy.** Manual Deploy > Deploy latest commit (`autoDeploy` is off). Check the log for `modules=["kitchen"]`, then `https://<name>.onrender.com/health`.
4. **Domain.** Service > Settings > Custom Domains > `preppr.vybd.ai`. At the DNS host, point the `preppr` CNAME at the `onrender.com` host Render shows (replacing Railway's). The Meta webhook URL (`https://preppr.vybd.ai/webhooks/whatsapp`) doesn't change.
5. **Keep it awake.** Free services sleep after 15 min without requests (about 1 min to wake), and the worker (queue, menu nudge, watchdog) stops while asleep. Add a free uptime monitor (e.g. UptimeRobot) on `https://preppr.vybd.ai/healthz` every 5 min. One always-on service uses about 744 of the 750 free hours a month, so a second free service won't fit.

## Deploying changes

Push to `main`, then Manual Deploy (dashboard, or the Render MCP). Settings changes: edit in the dashboard, then redeploy.

## Before real customers

Move to an always-on plan (Render Starter). Sleeping and cold starts are fine for test days only.
