/**
 * Ask Meta to send a coexistence number's contacts and chat history to our
 * webhook (`smb_app_data`). Meta allows it once per onboarding, only within
 * 24 h of it, so signup requests it right away and `pnpm wa:sync` is the
 * manual retry. Both requests are always tried: one failing says nothing
 * about the other.
 */
export const SYNC_TYPES = ["smb_app_state_sync", "history"] as const;
export type SyncType = (typeof SYNC_TYPES)[number];

export type SyncResult = {
  type: SyncType;
  ok: boolean;
  status: number;
  /** Meta's reason when refused (no token, no ids). */
  detail?: string;
  /** Refused because the 24 h after onboarding are over: retrying won't help. */
  windowClosed?: boolean;
};

/** Request contacts then history for one number; never throws on a Graph refusal. */
export async function requestCoexistenceSync(opts: { graphVersion: string; phoneNumberId: string; token: string }): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  for (const type of SYNC_TYPES) {
    try {
      const res = await fetch(`https://graph.facebook.com/${opts.graphVersion}/${opts.phoneNumberId}/smb_app_data`, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", sync_type: type }),
      });
      if (res.ok) {
        out.push({ type, ok: true, status: res.status });
        continue;
      }
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number; error_data?: { details?: string } } };
      const detail = json.error?.error_data?.details ?? json.error?.message ?? "";
      out.push({ type, ok: false, status: res.status, detail: detail.slice(0, 300), windowClosed: /time window|within 24 hours/i.test(detail) });
    } catch (e) {
      out.push({ type, ok: false, status: 0, detail: e instanceof Error ? e.message.slice(0, 300) : String(e) });
    }
  }
  return out;
}
