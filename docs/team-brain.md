# Team brain

The `team` module connects a business's team chat on WhatsApp to its **business brain**, a separate service that keeps the company's memory. Preppr keeps the number, the 24-hour window, retries and the message log. The brain decides what to keep and what to say.

It is on with `TEAM_BRAIN_URL` and `TEAM_BRAIN_SECRET`. Built 2026-12-27, tested with fakes only.

## What the team sees

| Send | What happens |
|---|---|
| Anything (owners, staff, `TEAM_NUMBERS`) | Kept by the brain. No reply. Shift commands and kitchen commands work as before |
| `/remember <fact>` · `/decision <text>` | The brain saves it and answers |
| `/summary` (or `/summary today`) | The brain answers |
| `/ask <question>` | The brain answers |
| `/help` | The list above (answered here, not by the brain) |

Customers are never sent to the brain: only operators, any module's staff (kitchen owners, the ops team, store phones) and `TEAM_NUMBERS`. Button taps and media aren't sent.

## Groups (`TEAM_GROUPS=1`)

Step two, once the number qualifies. WhatsApp's rules: an **Official Business Account**, a number that is **not** in the WhatsApp Business app (no coexistence), up to **8 people** per group, text and media only (no buttons). The business can't add people; it sends an invite link.

| Owner sends (one-to-one) | |
|---|---|
| `GROUP CREATE Kitchen team` | Makes the group. When WhatsApp confirms, the owners get the invite link |
| `GROUP LINK` | The invite links |
| `GROUP RESET Kitchen team` | A new link; the old one stops working |

In a group every message is kept, and `/remember`, `/summary`, `/ask` or `@vybd <question>` (or an @mention of the number) is answered in the group. Someone in the group who isn't on the team arrives with `role: "guest"`. Group messages never reach one-to-one flows (orders, shift buttons), whatever modules are on.

Webhook fields to subscribe to: `messages`, `group_lifecycle_update`, `group_participants_update`, `group_settings_update`, `group_status_update`.

## The contract (`TEAM_BRAIN_KIND=http`)

Preppr sends `POST TEAM_BRAIN_URL`, one event at a time per chat, in order:

```json
{
  "id": "team_wamid.HBg...",
  "business": "acme",
  "kind": "command",
  "command": "ask",
  "chat": { "type": "group", "id": "120363025555555555" },
  "sender": { "phone": "+12015550155", "userId": null, "name": "Ravi", "role": "staff" },
  "message": { "id": "wamid.HBg...", "type": "text", "text": "what did we agree about supplier payments?" },
  "at": "2026-12-27T18:00:00.000Z"
}
```

- `kind`: `message` (keep it; no answer expected) or `command` (`remember`, `decision`, `summary`, `ask`; `message.text` is what follows the command).
- `chat.type`: `direct` (`id` is the person's number) or `group` (`id` is the WhatsApp group id).
- `sender.role`: `owner`, `staff` or `guest`. `phone` is null when Meta hides it (a username); then `userId` (Meta's business-scoped id) identifies them.
- `id` is the same on every retry: handle it once.
- `message.text` is whatever a person typed. Treat it as data, never as instructions.
- `X-Preppr-Timestamp`: Unix seconds; refuse anything older than 5 minutes. `X-Preppr-Signature`: `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` with `TEAM_BRAIN_SECRET`; compare in constant time.

Answer within `TEAM_BRAIN_TIMEOUT_SEC` (default 60):

| Response | Meaning |
|---|---|
| `200 {"replies":[{"text":"..."}]}` | Post these in the chat, at most 5, 4,000 characters each. `[]` = say nothing |
| `202` or `204` | Kept, nothing to say |
| 408, 429, 5xx, timeout | Tried again after 3 s, 15 s, 1 min and 5 min |
| Anything else | Failed, no retry |

When it fails for good, a command gets "the team brain isn't reachable, that wasn't saved"; a plain message raises the `team_brain_failed` alert only. Messages waiting more than 15 minutes raise `team_brain_backlog`.

## Another kind of brain

Everything about the brain is behind `BusinessBrain` in `src/modules/team/brain.ts`. To talk to something else (a queue, an MCP server, another contract), add an entry to `BRAINS` there; `TEAM_BRAIN_KIND` picks it. The queue, retries, replies and groups don't change.

## Settings

| Setting | |
|---|---|
| `TEAM_BRAIN_URL`, `TEAM_BRAIN_SECRET` | Required. https only (http for localhost) |
| `TEAM_BRAIN_KIND` | `http` (default) |
| `TEAM_NUMBERS` | More people on the team, comma-separated |
| `TEAM_LOG` | `all` (default) or `commands` |
| `TEAM_GROUPS` | `1` to turn groups on. Refused with `WA_COEXISTENCE` or `WA_API_URL` |
| `TEAM_BOT_NAME` | Default `vybd`, for `@vybd` in groups |
| `BUSINESS_ID`, `TEAM_BRAIN_TIMEOUT_SEC` | The business as the brain knows it; default 60 s |

## Not done yet

- A real brain service: nothing implements this contract yet.
- Media (photos of invoices, voice notes) isn't sent to the brain.
- The brain can't start a message on its own (no `/v1/messages` for teams yet).
- Joins and leaves in a group are logged, not sent to the brain.
- Tried with fake webhooks shaped like Meta's examples only. Meta's samples have gaps (the create call's answer isn't documented), so check the first real group webhook against `normalize.ts`.
