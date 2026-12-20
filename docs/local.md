# Run it on this computer

Several businesses on your Mac, in Docker: the service, one Postgres with a database per business, and a stand-in brain with fixed answers. Same code and same setup as the real deployment. Nothing is sent to WhatsApp.

```sh
pnpm local up
```

Needs Docker Desktop open and about 2 GB of free disk. The first run writes `.env.local` (random local secrets, gitignored) and adds two demo businesses.

## Try it

```sh
pnpm local say demo-shop +12015550123 "What are your hours?"   # customer, answered by the brain
pnpm local say demo-team +12015550100 "TEAM"                   # owner, team and shifts
```

`say` pretends to be that phone and prints the reply. It refuses a business that sends real messages.

| Command | |
|---|---|
| `pnpm local biz list` | Every `pnpm biz` command works this way (`show`, `set`, `secret`, `pause`, `activate`) |
| `pnpm local logs` | Follow the service's log |
| `pnpm local down` | Stop. Data is kept |
| `pnpm local up` | Start again, with your latest code |

Pages: `http://localhost:8090/health`, `http://demo-shop.preppr.localhost:8090/health`. Nothing starts by itself when Docker opens.

## Add your own business

```sh
pnpm local db acme                      # prints the database URL to use below
pnpm local biz add acme "Acme Candles"
pnpm local biz set acme BOT_NUMBER=+12015550193 WA_PHONE_NUMBER_ID=1003 WA_DRY_RUN=1 BOT_MODE=live BRAIN_URL=http://localhost:8091/
pnpm local biz secret acme DATABASE_URL
pnpm local biz secret acme BRAIN_SECRET
pnpm local biz activate acme
```

A brain running on the Mac itself, outside Docker, needs an https address: plain http is accepted only for `localhost`, which here means inside Docker. The `kitchen` module also needs a model key (`LLM_*` or `ANTHROPIC_API_KEY`).

## Real WhatsApp messages

Meta has to reach this computer, so it needs a public tunnel, and the Mac must stay awake and online. Fine for an afternoon with Meta's test number, not for a customer. `cloudflared tunnel --url http://localhost:8090` gives a temporary https address; put `<address>/webhooks/whatsapp` in the Meta app, set `WA_APP_SECRET` and `WA_VERIFY_TOKEN` in `.env.local` to that app's values, and set the business's real `WA_PHONE_NUMBER_ID` and `WA_TOKEN` with `WA_DRY_RUN=0`.

Files: `deploy/local/`, `scripts/local.ts`.
