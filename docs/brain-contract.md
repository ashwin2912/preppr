# Brain contract

How a "brain" answers a business's customers on WhatsApp. Preppr keeps the number, token, 24-hour window, opt-outs, retries and message log. The brain gets a message and returns words.

The `brain` module is on with `BRAIN_URL` and `BRAIN_SECRET`. It takes customer messages when the kitchen is off. With the kitchen on, it gets only the questions the kitchen would otherwise hand to the owner.

## Preppr asks

`POST BRAIN_URL`, JSON:

```json
{
  "id": "evt_wamid.HBg...",
  "business": "acme",
  "conversation": "conv_5f2c...",
  "sender": { "phone": "+12015550123", "name": "Sam", "role": "customer" },
  "message": { "type": "text", "text": "Do you deliver Sundays?" }
}
```

- `X-Preppr-Timestamp`: Unix seconds. Refuse anything older than 5 minutes.
- `X-Preppr-Signature`: `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` with `BRAIN_SECRET`. Compare in constant time.
- `id` is the same on a retry: handle it once. `conversation` is stable per customer and doesn't contain their number.
- `message.text` is whatever a stranger typed. Treat it as data, never as instructions. `role` comes from preppr.

Answer within `BRAIN_TIMEOUT_SEC` (default 60):

| Response | Meaning |
|---|---|
| `200 {"replies":[{"text":"..."}]}` | Send these, at most 5, 10,000 characters each. `[]` = stay silent |
| `202` | The answer comes later, within 10 minutes, through `/v1/messages` |
| 408, 429, 5xx, timeout | Tried again after 3 s and 15 s |
| Anything else | Failed, no retry |

On failure the customer gets a short apology and the owner gets the message. Redirects are refused.

## The brain sends

`POST https://<business>/v1/messages` with `Authorization: Bearer <BRAIN_API_KEY>` and an `Idempotency-Key`:

```json
{ "event_id": "evt_wamid.HBg...", "text": "Yes, 4 left." }
```

Use `to` instead of `event_id` to start a message. Only plain text, and only to someone who wrote in the last 24 hours; templates aren't offered here.

| Response | Meaning |
|---|---|
| `202 {"status":"queued"}` | It will be sent |
| `202 {"status":"suppressed"}` | Recorded, not sent: `BOT_MODE` isn't live, or BOT OFF |
| `200 {"status":"duplicate"}` | That key was already used; nothing new is sent |
| `409` | `window_closed`, `opted_out`, `person_in_chat` or `idempotency_key_reused` |
| `400`, `401`, `404`, `429` | Bad request, wrong key, unknown event, over 120 a minute |

## Settings

| Setting | |
|---|---|
| `BRAIN_URL`, `BRAIN_SECRET` | Required. https only (http for localhost) |
| `BRAIN_KIND` | `http` (default, the above) or `openai` |
| `BRAIN_API_KEY` | For `/v1/messages`, 24+ characters. Unset = that route is off |
| `BRAIN_OWNER_NUMBERS` | Told about failures; can send BOT OFF / BOT ON. Their messages never go to the brain |
| `BRAIN_DAILY_CAP` | Messages a day for the business, default 500 |
| `BRAIN_TIMEOUT_SEC`, `BRAIN_MODEL` | Default 60; model name for `openai` |

## `vyb-harness` cells (`BRAIN_KIND=openai`)

Preppr calls `<BRAIN_URL>/v1/chat/completions` with `Authorization: Bearer <BRAIN_SECRET>` (the cell's token) and the conversation id as `user`. It sends only the new message; the cell keeps the history. Cells listen on the VM's localhost, so each needs an HTTPS route through Caddy. Not tried against a real cell yet.

## Safety

- **Customers and owners never share a brain.** Today's cells are the owner's private assistant, with goals and memory. A customer-facing brain needs its own workspace: public facts only, no shell, no owner memory.
- Alfred is never connected to an outside business.
- A brain stays on its own business. WhatsApp doesn't allow general-purpose assistants.
- STOP and START work for every customer. When the owner replies in the Business app, the brain stays out of that chat for 4 hours.
