import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type { BrainConfig } from "./config";

export const MAX_REPLIES = 5;
export const MAX_REPLY_CHARS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export type BrainRequest = { eventId: string; phone: string; name: string | null; text: string };
export type BrainAnswer =
  /** An empty list = the brain chose to stay silent. */
  | { kind: "replies"; texts: string[]; promptTokens?: number; completionTokens?: number }
  /** It will call POST /v1/messages later. */
  | { kind: "later" };

export class BrainError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** `sha256=<hex>` over `<timestamp>.<body>`, so an old request can't be replayed under a new time. */
export const signBrain = (secret: string, timestamp: string, body: string) => `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;

/** One id per customer of one business; stable, and not their phone number. */
export const conversationId = (business: string, phone: string) => `conv_${createHash("sha256").update(`${business}:${phone}`).digest("hex").slice(0, 32)}`;

const RepliesSchema = z.object({ replies: z.array(z.object({ text: z.string().trim().min(1).max(MAX_REPLY_CHARS) })).max(MAX_REPLIES) });
const CompletionSchema = z.looseObject({
  choices: z.array(z.looseObject({ message: z.looseObject({ content: z.string().nullish() }) })).min(1),
  usage: z.looseObject({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() }).nullish(),
});

/** Ask the brain once. Throws BrainError; never puts message text or the answer into the error. */
export async function askBrain(b: BrainConfig["brain"], req: BrainRequest, now: Date, signal: AbortSignal): Promise<BrainAnswer> {
  const conversation = conversationId(b.business, req.phone);
  const headers: Record<string, string> = { "content-type": "application/json" };
  let url = b.url;
  let body: string;
  if (b.kind === "openai") {
    if (!/\/chat\/completions$/.test(url)) url = `${url.replace(/\/+$/, "")}/v1/chat/completions`;
    body = JSON.stringify({ model: b.model, user: conversation, messages: [{ role: "user", content: req.text }] });
    headers.authorization = `Bearer ${b.secret}`;
  } else {
    body = JSON.stringify({
      id: req.eventId,
      business: b.business,
      conversation,
      sender: { phone: req.phone, name: req.name, role: "customer" },
      message: { type: "text", text: req.text },
    });
    const at = String(Math.floor(now.getTime() / 1000));
    headers["x-preppr-timestamp"] = at;
    headers["x-preppr-signature"] = signBrain(b.secret, at, body);
  }

  let res: Response;
  let raw: string;
  try {
    // A redirect would carry the message and token to another address.
    res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.any([signal, AbortSignal.timeout(b.timeoutMs)]), redirect: "error" });
    raw = await res.text();
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    throw new BrainError(timedOut ? `brain timed out after ${b.timeoutMs / 1000} s` : `brain unreachable: ${e instanceof Error ? e.name : "error"}`, true);
  }
  if (!res.ok) throw new BrainError(`brain returned ${res.status}`, res.status >= 500 || res.status === 429 || res.status === 408);
  if (b.kind === "http" && res.status === 202) return { kind: "later" };
  if (raw.length > MAX_RESPONSE_BYTES) throw new BrainError("brain response too large", false);

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new BrainError("brain response is not JSON", true);
  }
  if (b.kind === "openai") {
    const c = CompletionSchema.safeParse(json);
    const text = c.success ? c.data.choices[0]!.message.content?.trim() : "";
    if (!c.success || !text) throw new BrainError("brain returned no answer", true);
    return { kind: "replies", texts: [text.slice(0, MAX_REPLY_CHARS)], promptTokens: c.data.usage?.prompt_tokens, completionTokens: c.data.usage?.completion_tokens };
  }
  const r = RepliesSchema.safeParse(json);
  if (!r.success) throw new BrainError("brain response doesn't match the contract", false);
  return { kind: "replies", texts: r.data.replies.map((x) => x.text) };
}
