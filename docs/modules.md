# Modules

Preppr is a shared messaging core (`src/core/`) and business modules (`src/modules/<name>/`). A deployment turns modules on by its settings. Today there are four:

| Module | On when | What it does |
|---|---|---|
| `kitchen` | `OWNER_NUMBERS` and `AREAS` are set | Owner commands and chat, customer onboarding and ordering, kitchen page, `/order`, cutoff, menu push, Sheet sync |
| `shopify` | `SHOPIFY_SHOP`, `SHOPIFY_WEBHOOK_SECRET`, `STORE_NAME`, `STORE_NUMBERS` are set | New-order alerts to a store's staff, STOP/START |
| `ops` | `OPS_OWNER_NUMBERS` is set | Team roles in the database, shifts, cover, reminders ([ops.md](ops.md)) |
| `brain` | `BRAIN_URL` and `BRAIN_SECRET` are set | Customer questions answered by an outside service ([brain-contract.md](brain-contract.md)) |
| `team` | `TEAM_BRAIN_URL` and `TEAM_BRAIN_SECRET` are set | The team's chat kept by the business brain; WhatsApp groups with `TEAM_GROUPS=1` ([team-brain.md](team-brain.md)) |

`MODULES=kitchen,shopify` forces the list. A listed module whose settings are missing fails at startup. Startup also fails when no module is on, and when a module's settings are only partly set.

## What core does

- WhatsApp in and out (`core/wa/`): providers (Meta, 360dialog), the 24 h window, the outbox, idempotency keys, rollout modes (`BOT_MODE`, `BOT OFF`).
- Inbound pipeline (`core/inbound/`): `raw_webhooks` → normalize → inbox → `handleInbound`. It stores the message, applies the rate limit, then routes it to a module.
- Coexistence history and contacts.
- Worker and queue (`core/jobs/`).
- Core watchdog: stuck queue, send failures, Business app idle.
- `/health`, `/readyz`, `/healthz`.
- The public home, privacy and Embedded Signup pages (`core/signup/`), HTML helpers and signed links (`core/web/`).
- `pnpm wa:check`.

## The contract (`src/core/module.ts`)

```ts
type Module = {
  name: string;
  config(env, core): object | undefined;     // own settings; undefined = off; throw when half-set
  staffPhones(cfg): string[];                // always allowed to receive (rollout gate)
  owners?(cfg): string[];                    // notifyOwners targets, "owner_delivery_failed" tag
  isStaff?(ctx, phone): Promise<boolean>;    // same, for staff kept in the database
  rateLimitExempt?(ctx, phone): boolean | Promise<boolean>;
  takes?(ctx, msg): Promise<boolean>;        // this message is ours, whoever claims the phone; strict
  claims?(ctx, phone): boolean | Promise<boolean>;  // phones this module knows by role
  handle?(ctx, msg, { profileName, markRead }): Promise<void>;
  fallback?: boolean | "backup";             // gets senders nobody claims; one `true`, "backup" only when there is none
  answers?(ctx, msg): Promise<boolean>;      // take a message another module couldn't answer (ctx.passOn)
  routes?(app, deps): void;
  periodic?(deps): Periodic[];               // run from the worker's start loop
  lanes?(deps): Lane[];                      // slow queues with their own loop, so they never hold up messages
  watchdog?(deps, { alert, opsAlert, firstTime, fired }): Promise<void>;
  templates?(cfg): TemplateDef[];            // wa:templates:sync, wa:check
  onEcho?(deps, to): Promise<void>;          // owner typed in the Business app (echo already stored)
  inboundFailed?(ctx, row, error): Promise<boolean>;  // true = handled; else core's generic apology
};
```

**Routing.** Modules are listed in `src/modules/index.ts` (`ALL_MODULES`), and that order is the claim order. First every module is asked whether it `takes` this exact message, so one person can use two modules (the kitchen owner types "Ravi Fri 5-11"). If none does, the first module whose `claims` returns true gets it: core marks it read and calls `handle`. Otherwise the fallback module's `handle` runs (the kitchen: customers and onboarding), and it calls `markRead` itself once it decides to answer. With no fallback, the message is tagged `unclaimed` and gets no reply.

**Config.** `loadConfig(env)` from `src/modules` merges core settings and each enabled module's slice into one `cfg`, with `cfg.modules` set to the enabled list. Module fields exist only while the module is on.

**Types.** Core types (`Ctx`, `Deps`, `CoreConfig`) know nothing about modules. Each module has a `ctx.ts` that adds its own settings and services (the kitchen adds `llm` and `sheets`) and casts once at the hook boundary.

## Rules

- Core never imports from `src/modules/`, and modules never import each other. `test/boundaries.test.ts` enforces this.
- Only `src/index.ts` (the entry), `src/modules/index.ts` (the list), `src/modules/services.ts` and `src/host/` (several businesses, [multi-business.md](multi-business.md)) know every module. Core and modules never import the host.
- A module's tables live in its own `schema.ts`. `drizzle.config.ts` lists every schema file. Core tables never reference module tables.
- Everything in CLAUDE.md "Rules that matter" applies inside modules too: send through `send()`, time from `ctx.now()`, idempotent handlers, money in code.

## Adding a module

1. Create `src/modules/<name>/` with:
   - `config.ts`: a zod schema over the env, returning the slice or `undefined`, and throwing when it's half set.
   - `ctx.ts`: the module's `Config`/`Ctx`/`Deps` and the casts.
   - `index.ts`: the `Module` object.
2. Add it to `ALL_MODULES` in `src/modules/index.ts`. Its position is its claim order. Add its slice type to `AppConfig`.
3. Tables: add `src/modules/<name>/schema.ts`, list it in `drizzle.config.ts`, run `pnpm db:generate`, and commit the migration.
4. If it sends templates outside the 24 h window: `templates()` returning utility `TemplateDef`s, with no prices or promotions. `pnpm wa:templates:sync` then creates them.
5. If it needs a service (model, API client), build it in `src/modules/services.ts` only when the module is on, as the kitchen's parser is.
6. Several businesses: add its settings to `SETTING_KEYS` or `SECRET_KEYS` in `src/host/settings.ts`, or `pnpm biz set` refuses them.
7. Tests:
   - Use `harness({ env, modules: ["<name>"] })`.
   - Add a "this module only" test like `test/storeOnly.test.ts`.
   - Keep `test/boundaries.test.ts` green.
8. Privacy: the `/privacy` text is still one page in `core/signup/privacy.ts`. Add what the module stores there (per-module sections are future work).

## Checklist

- [ ] `pnpm typecheck && pnpm test && pnpm build`
- [ ] `pnpm db:generate` makes only the migration you meant
- [ ] Existing envs still load the same modules (`.env.assistant` → kitchen)
- [ ] An env with only the new module boots, with no kitchen routes or jobs
