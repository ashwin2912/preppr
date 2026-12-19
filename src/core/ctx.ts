import type { CoreConfig } from "./config";
import type { Q } from "./db/client";
import type { WaClient } from "./wa/client";
import type { Incoming } from "./wa/types";

/**
 * Everything a handler needs. `db` is the open transaction while handling a
 * message. Modules extend it with their own settings and services (the
 * kitchen's parser and Sheet export: src/modules/kitchen/ctx.ts).
 */
export type Ctx = {
  db: Q;
  wa: WaClient;
  cfg: CoreConfig;
  now: () => Date;
  /**
   * Idempotency keys for queued replies: `<prefix>:<n>`. The worker sets the
   * prefix to the inbound wamid, so a retried handler can't queue a reply twice.
   */
  out?: { prefix: string; n: number };
  /**
   * BOT_MODE=assist: this handler's customer replies are safe to send (a
   * high-confidence order summary, or the confirm/change flow after one).
   */
  assist?: boolean;
  /**
   * Offer a message this module can't answer to a module that `answers`
   * (the brain). True = it took the message; false or unset = deal with it here.
   */
  passOn?: (msg: Incoming) => Promise<boolean>;
  /** Wake the worker after queueing work. */
  kick?: () => void;
};
