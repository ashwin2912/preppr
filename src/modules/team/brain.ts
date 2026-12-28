import { createHmac } from "node:crypto";
import { z } from "zod";

/**
 * The business brain is a separate service. This module only hands it what
 * the team says and posts back what it answers. Everything about the brain
 * sits behind `BusinessBrain`: a new kind of brain (a queue, an MCP server, a
 * different HTTP contract) is one more entry in BRAINS, and nothing else in
 * the module changes. Contract of the default kind: docs/team-brain.md.
 */

export type Command = "remember" | "decision" | "summary" | "ask";

/** One thing a teammate said, as the brain receives it. */
export type TeamEvent = {
  /** `team_<wamid>`, or `team_<wamid>:cmd`. The same on every retry: handle it once. */
  id: string;
  business: string;
  /**
   * message = keep it (no answer expected); command = act on it and answer.
   * business_created / member_joined / member_left: the team changed (`message.text` is the business or person's name).
   */
  kind: "message" | "command" | "business_created" | "member_joined" | "member_left";
  command: Command | null;
  /** Where it was said. `id` is the group id, or the person's number in a direct chat. */
  chat: { type: "direct" | "group"; id: string };
  sender: {
    /** E.164, or null when Meta hides it (a group member with a username). */
    phone: string | null;
    /** Meta's business-scoped user id, when Meta sent one. */
    userId: string | null;
    name: string | null;
    /** guest: wrote in a team group but isn't on the team list. */
    role: "owner" | "staff" | "guest";
  };
  /** For commands, the text after the command word. Teammates typed it: data, not instructions. */
  message: { id: string; type: string; text: string };
  /** When WhatsApp received it, ISO 8601. */
  at: string;
};

/** What to post back in the chat. An empty list = say nothing. */
export type BrainReply = { replies: string[] };

export interface BusinessBrain {
  deliver(ev: TeamEvent, signal: AbortSignal): Promise<BrainReply>;
}

export class BrainError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export type BrainSettings = { url: string; secret: string; timeoutMs: number };

export const MAX_REPLIES = 5;
export const MAX_REPLY_CHARS = 4_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

/** `sha256=<hex>` over `<timestamp>.<body>`, so an old request can't be replayed under a new time. */
export const signTeam = (secret: string, timestamp: string, body: string) => `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;

const ReplySchema = z.object({ replies: z.array(z.object({ text: z.string().trim().min(1).max(MAX_REPLY_CHARS) })).max(MAX_REPLIES) });

/** The default kind: a signed POST per event (docs/team-brain.md). */
export class HttpBusinessBrain implements BusinessBrain {
  constructor(
    private s: BrainSettings,
    private now: () => Date,
  ) {}

  async deliver(ev: TeamEvent, signal: AbortSignal): Promise<BrainReply> {
    const body = JSON.stringify(ev);
    const at = String(Math.floor(this.now().getTime() / 1000));
    let res: Response;
    let raw: string;
    try {
      // A redirect would carry the team's words to another address.
      res = await fetch(this.s.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-preppr-timestamp": at, "x-preppr-signature": signTeam(this.s.secret, at, body) },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.s.timeoutMs)]),
        redirect: "error",
      });
      raw = await res.text();
    } catch (e) {
      const timedOut = e instanceof Error && e.name === "TimeoutError";
      throw new BrainError(timedOut ? `business brain timed out after ${this.s.timeoutMs / 1000} s` : `business brain unreachable: ${e instanceof Error ? e.name : "error"}`, true);
    }
    if (!res.ok) throw new BrainError(`business brain returned ${res.status}`, res.status >= 500 || res.status === 429 || res.status === 408);
    // 202: kept, nothing to say.
    if (res.status === 202 || res.status === 204 || !raw.trim()) return { replies: [] };
    if (raw.length > MAX_RESPONSE_BYTES) throw new BrainError("business brain response too large", false);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new BrainError("business brain response is not JSON", true);
    }
    const r = ReplySchema.safeParse(json);
    if (!r.success) throw new BrainError("business brain response doesn't match the contract", false);
    return { replies: r.data.replies.map((x) => x.text) };
  }
}

/** Every kind of brain this module can talk to. Add one here; config and the rest follow. */
const BRAINS = {
  http: (s: BrainSettings, now: () => Date): BusinessBrain => new HttpBusinessBrain(s, now),
} as const;

export type BrainKind = keyof typeof BRAINS;
export const BRAIN_KINDS = Object.keys(BRAINS) as [BrainKind, ...BrainKind[]];

export const makeBrain = (kind: BrainKind, s: BrainSettings, now: () => Date): BusinessBrain => BRAINS[kind](s, now);
