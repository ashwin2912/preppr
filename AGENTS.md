# Handoff: open items

Read `CLAUDE.md` first. Delete this file when everything below is done.

## Done 2026-11-26
- Production back up on new Neon project `vybd` (`weathered-grass-18825116`, org `org-round-voice-65727218`, branch `production`). Railway `DATABASE_URL` = direct (unpooled) URL. `/healthz`, `/readyz` (db ok), `/`, `/signup`, `/privacy` all 200 on `https://preppr.vybd.ai`; `/data-deletion` 302 to `/privacy#deletion`.
- User decisions: start fresh (old data not copied; owner re-enters dishes and the WhatsForm link); idle-polling quota fix not now (watch CU-hours in Neon Console); local dev = PGlite (`DATABASE_URL` lines commented out in `.env`; old project's URLs in `.env.old-neon`).
- Docs: domain swapped to `preppr.vybd.ai`, Neon move recorded, tracker in `docs/tech-provider.md` updated.

## Still to do
1. Webhooks on the new Meta app (tracker row "Webhooks on new app" in `docs/tech-provider.md`): unblocked, `ES_APP_SECRET` is set.
2. App Review: user uploads videos, ticks agree boxes, submits. `/privacy` responds (checked 2026-11-26).
3. Commit only when the user asks. Don't commit `videos/`, `.DS_Store` or `.env*`.

Open, not urgent: `daily_order_open` classified as Marketing ("Template category" in `docs/tech-provider.md`). If the Free quota runs out again, the likely cause is the worker's polling (`src/core/jobs/worker.ts`): back off when idle, wake on webhook receipt.
