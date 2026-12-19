import type { Ctx } from "../ctx";
import { opsEvents } from "../schema";

/** Append to the log once per (cause, action, subject); `cause` is the message id, so retries don't log twice. */
export async function logEvent(ctx: Ctx, actor: string, action: string, subject: string, data: Record<string, unknown>, cause: string) {
  await ctx.db
    .insert(opsEvents)
    .values({ dedupeKey: `${cause}:${action}:${subject}`, actor, action, subject, data, at: ctx.now() })
    .onConflictDoNothing();
}
