# Deploying Shopify alerts for a store (separate copy)

Runbook for putting the Shopify module live for one store, as its own deployment next to the kitchen. What the alerts do and their settings: [`shopify-alerts.md`](shopify-alerts.md). How modules work: [`modules.md`](modules.md).

**Status (2026-12-07):** first store: Keshida Layone. Done: steps 1–2 and the env skeleton.
- Railway service `keshida-layone-store` (project `preppr`), domain `https://keshida-layone-store-production.up.railway.app` (no custom domain yet). Linked from worktree `../preppr-store` (branch `store-deploy`); the main checkout stays linked to `preppr`.
- Neon project `vybd` (`weathered-grass-18825116`, reachable with the `neon` CLI, not the Neon MCP), schema-only branch `keshida-layone-store` (`br-cool-sky-bdbtw5gm`), empty database `store` (direct URL). The branch's `neondb` holds the kitchen's schema, no rows; unused.
- `.env.store` in the worktree: `DATABASE_URL`, `PUBLIC_URL`, `JOB_SECRET`, `ADMIN_SECRET`, `WA_VERIFY_TOKEN` filled. Still needed before the first `railway up` (boot fails without them): the WhatsApp values (store's own Meta app) and `SHOPIFY_SHOP`, `SHOPIFY_WEBHOOK_SECRET`, `STORE_NAME`, `STORE_NUMBERS`.

## Shape

| | Kitchen (running) | Store (this doc) |
|---|---|---|
| Railway | project `preppr`, service `preppr`, `preppr.vybd.ai` | project `preppr`, new service (e.g. `preppr-store`), own domain (e.g. `store.vybd.ai`) |
| Env file | `.env.assistant` | `.env.store` (from `deploy/store.env.example`) |
| Modules | `kitchen` (from `OWNER_NUMBERS` + `AREAS`) | `MODULES=shopify` |
| Database | Neon `vybd` / `production` | own Neon branch or database, never the kitchen's |
| WhatsApp | Meta test number | the store's own number |
| Secrets | own | new `JOB_SECRET`, `ADMIN_SECRET`, `WA_VERIFY_TOKEN` |

Same code, same build. Only settings differ. Shopper messages to the store's number get no reply (no module claims them, tag `unclaimed`); `OWNER_ONLY` isn't needed.

## Steps

1. **Railway service.** In project `preppr`, add a service, generate or attach a domain. Link this checkout to it: `railway service <name>` (check with `railway status`). **Switch back to `preppr` before deploying the kitchen**, since `railway up` deploys to whatever is linked.
2. **Database.** New Neon branch or database (Neon project `vybd`). Direct URL into `DATABASE_URL`. Migrations run at boot; the kitchen tables get created but stay empty.
3. **WhatsApp number.** The store's own number, connected either:
   - through the store's own Meta app (by hand, no App Review), webhook URL `https://<store domain>/webhooks/whatsapp`; or
   - under our app via `/signup` (needs Tech Provider approval, `tech-provider.md`). One Meta app has one webhook URL (the kitchen's), so the store's WABA then needs a per-WABA override callback URL. Check Meta's current docs (`override_callback_uri` on `subscribed_apps`) before relying on it.
4. **Env.** `cp deploy/store.env.example .env.store`, fill in, then `sh scripts/railway-push-env.sh .env.store`, then `railway up`.
5. **Boot check.** `/health` ok, startup log shows `modules: ["shopify"]`, `/admin/kitchen` returns 404. `ENV_FILE=.env.store pnpm wa:check`.
6. **Template.** `ENV_FILE=.env.store pnpm wa:templates:sync` creates `store_new_order`; wait for approval as **utility**, then set `STORE_TEMPLATE=store_new_order` and push + `railway up` again. Without it, alerts to staff outside the 24 h window are skipped.
7. **Shopify.** Store admin, Settings > Notifications > Webhooks: "Order creation", JSON, URL `https://<store domain>/webhooks/shopify`. Copy the signing secret into `SHOPIFY_WEBHOOK_SECRET`.
8. **Staff.** Get each staff member's OK; they message the number once (opens the window). Test STOP and START.
9. **Live check.** Check Meta's current per-message price, place one real order, confirm the alert, confirm no order body is stored (`raw_webhooks` holds WhatsApp bodies only).

## Before production

- `/privacy` is still one page written for the kitchen and store together (`src/core/signup/privacy.ts`). Read it as the store's customers would and fix it if it misleads.
- Rotate anything pasted in chat. Keep `.env.store` out of git (`.env.*` is ignored).

## Working on this in a separate Claude session

- Start the session in this repo on `main` (or a worktree: `git worktree add ../preppr-store -b store-deploy`), and point it at this file.
- The kitchen session and the store session share Railway's link per folder: in a worktree run `railway link` and pick the store service there, so neither session deploys to the other's service.
- Code changes for the store go in `src/modules/shopify/` only; keep `pnpm typecheck && pnpm test && pnpm build` green and merge to `main` before deploying either copy.
