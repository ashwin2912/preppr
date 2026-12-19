import { detectShape } from "../core/wa/normalize";

export type Part = {
  /** Meta's id of the number this is about; null for account-level changes. */
  phoneNumberId: string | null;
  wabaId: string | null;
  body: unknown;
  /** What to store and hash. */
  raw: string;
};

type Change = { field?: string; value?: { metadata?: { phone_number_id?: unknown } } };
type Entry = { id?: unknown; changes?: Change[] };

/**
 * One Meta delivery can carry several numbers. Split it into one body per
 * number, in order. A body about one number is passed on exactly as received;
 * a split one is rebuilt the same way each time, so redeliveries dedupe.
 */
export function splitWebhook(raw: string, body: unknown): Part[] {
  if (detectShape(body) !== "meta_entry") return [{ phoneNumberId: null, wabaId: null, body, raw }];
  const envelope = body as { entry: Entry[] };
  const parts = new Map<string, { phoneNumberId: string | null; wabaId: string | null; entry: Entry[] }>();
  for (const entry of envelope.entry) {
    const wabaId = entry?.id == null ? null : String(entry.id);
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const id = change?.value?.metadata?.phone_number_id;
      const phoneNumberId = id == null ? null : String(id);
      const key = phoneNumberId ? `p:${phoneNumberId}` : `w:${wabaId}`;
      const part = parts.get(key) ?? { phoneNumberId, wabaId, entry: [] };
      parts.set(key, part);
      part.entry.push({ ...entry, changes: [change] });
    }
  }
  if (parts.size <= 1) {
    const [only] = parts.values();
    return only ? [{ phoneNumberId: only.phoneNumberId, wabaId: only.wabaId, body, raw }] : [];
  }
  return [...parts.values()].map((p) => {
    const b = { ...envelope, entry: p.entry };
    return { phoneNumberId: p.phoneNumberId, wabaId: p.wabaId, body: b, raw: JSON.stringify(b) };
  });
}
