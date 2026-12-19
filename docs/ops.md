# Ops: run the team from WhatsApp

The `ops` module turns the business's WhatsApp number into an assistant for owners, managers and staff. Built 2026-12-14: team and shifts. Not deployed, and tested only with fakes. Inventory, the brain and custom trackers are planned below.

It runs alone (a cafe) or next to the kitchen module on the same number.

## Using it

**Owner or manager**

| Send | What happens |
|---|---|
| A shared contact, or `TEAM ADD +12015551234 Ravi` (add `manager` at the end for a manager) | Adds them and returns a join link to forward |
| `TEAM`, `TEAM REMOVE Ravi`, `TEAM INVITE` | List, remove, join link |
| `Ravi Fri 5-11` (one shift per line; also `Mon-Fri`, `Wed, Sat`, `Dec 18`, `tomorrow`, `17:00-23:00`) | Preview with AM/PM, then **Send** or **Discard** |
| `SHIFTS`, `SHIFTS TODAY`, `SHIFTS TOMORROW` | Who works when, and who answered |
| `SHIFT CANCEL 12`, `SHIFT COVER 12` | Cancel and tell them; offer it to everyone who is free |

**Staff:** **Accept** / **Can't work** buttons, `SHIFTS` (their own only), `CAN'T 12`, `STOP` / `START`.

When someone can't work, managers get a message with **Offer to team**. The first person to tap **I'll take it** gets the shift.

## Rules it keeps

- Nothing is saved or sent before a manager taps **Send**. One bad line stops the whole message.
- Nobody gets a message until they have written to the number once (WhatsApp opt-in). Waiting offers follow their first message.
- Only the owner adds, changes or removes managers. Roles are checked on every tap.
- No double-booking; shifts of at most 16 hours, up to 90 days ahead.
- Reminders go out `OPS_REMIND_HOURS` before the start, or at 8 PM the evening before when that would be earlier than 8 AM. Managers hear about anyone who never answered or couldn't be reached.
- Everything is logged in `ops_events`, which is never edited.
- The reader is plain code, with no model: it needs no LLM key and can't invent a shift.

## Going live

1. Own service, database and WhatsApp number per business. Settings: the core ones, `OPS_OWNER_NUMBERS`, `KITCHEN_NAME` (the business name in messages), `TZ`, `WA_WABA_ID`.
2. Always-on hosting. On a plan that sleeps, reminders stop.
3. `pnpm wa:templates:sync` submits `shift_offer`, `shift_reminder`, `shift_cover` and `shift_update`. They need approval on **each** business's WhatsApp account; approval of our Meta app doesn't cover them. If Meta files one as Marketing, US numbers won't get it.
4. Set `OPS_TEMPLATES=1` once all four are approved. Until then, people who haven't written in 24 hours can't be messaged, and the manager is told so.
5. `pnpm wa:check`, then try it with two phones: add, join, offer, can't work, cover, cancel.

## Known limits

- Staff messages go to this module. On a number shared with the kitchen, a staff member can't also order as a customer from the same phone.
- A send Meta rejects later (a number not on WhatsApp) raises the core alert but isn't reported to the manager.
- Fixed wording only: "can Ravi do Friday evening?" gets the help text.
- No availability, time off, clock-in, hours or pay. Scheduling laws (advance notice, breaks, minors) are not checked.
- The public `/privacy` page mentions teams since 2026-12-14; have it reviewed before launch.

## Plan

Each step ships alone. Numbers are computed in code, changes need a confirm tap, and everything is logged.

1. **Team and shifts:** done, above. Next is a pilot with one cafe.
2. **Inventory:** `stock_items` (name, aliases, unit, low level, supplier) and an append-only `stock_moves` (received, used, wasted, counted). The stock level is the sum of moves since the last count, never an edited number. "used 2 bags rice", "paneer 3 left". Low stock goes to managers; `REORDER` lists by supplier. With the kitchen module, orders could reduce stock through a core event, since modules can't import each other.
3. **Natural language:** a small model behind the strict readers, choosing one known action with ids only. Code checks it and the same preview follows. Move the model client from the kitchen module to core first.
4. **Brain:** one markdown folder per business (recipes, suppliers, rules, how-tos) with the source of each fact. Answers only from it, or "I don't know, I've asked the manager". New facts are suggested from chats and saved once an owner approves.
5. **Custom trackers (the flexible data store):** `trackers` (name, fields with types, schedule, who fills it in) and append-only `tracker_entries` (JSON checked against the fields). "Track fridge temperature twice a day" drafts one for the owner to confirm. The model never writes SQL or changes tables. Views over trackers, stock, shifts and orders give one place for reports.
6. **Several businesses in one deployment:** around the fourth or fifth; `platform-plan.md` M1–M4.

Before the pilot we need: the manager, number of staff, the WhatsApp number to use, and how shifts and stock are handled today.
