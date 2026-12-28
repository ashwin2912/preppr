import type { CoreConfig } from "../config";
import { classifySendError } from "./errors";

/**
 * WhatsApp groups (Cloud API Groups API). A group is addressed in our tables
 * by a chat key, `group:<GROUP_ID>`, wherever a phone would go (inbox,
 * messages, outbox). That keeps one group's messages in order, gives the group
 * its own 24 h window (any participant's message opens it for the whole
 * group, as Meta counts it), and needs no new core tables.
 *
 * Meta's rules (2026-12): Official Business Account only, never on a number
 * that is also in the WhatsApp Business app (coexistence), at most 8
 * participants, text/media/templates only (no buttons or lists). The business
 * can't add people: it sends an invite link.
 */
export const GROUP_PREFIX = "group:";

export const groupChat = (groupId: string) => `${GROUP_PREFIX}${groupId}`;
export const isGroupChat = (chat: string) => chat.startsWith(GROUP_PREFIX);
export const groupIdOf = (chat: string) => (isGroupChat(chat) ? chat.slice(GROUP_PREFIX.length) : null);

export type JoinApproval = "auto_approve" | "approval_required";

/** The Groups API calls we use. Results of create/delete come later, by webhook. */
export interface WaGroups {
  create(input: { subject: string; description?: string; joinApproval?: JoinApproval }): Promise<{ requestId: string | null; groupId: string | null }>;
  inviteLink(groupId: string): Promise<string>;
  resetInviteLink(groupId: string): Promise<string>;
  remove(groupId: string): Promise<void>;
}

const SUBJECT_MAX = 128;
const DESCRIPTION_MAX = 2048;

/** Graph API, with the number's token. Not for a BSP proxy (WA_API_URL): their group endpoints differ. */
export class GraphWaGroups implements WaGroups {
  constructor(private cfg: Pick<CoreConfig, "waToken" | "waPhoneNumberId" | "waGraphVersion">) {}

  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(`https://graph.facebook.com/${this.cfg.waGraphVersion}/${path}`, {
      method,
      headers: { authorization: `Bearer ${this.cfg.waToken}`, "content-type": "application/json" },
      body: body ? JSON.stringify({ messaging_product: "whatsapp", ...body }) : undefined,
      redirect: "error",
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw classifySendError("Groups API", res.status, json);
    return json;
  }

  async create(input: { subject: string; description?: string; joinApproval?: JoinApproval }) {
    const subject = input.subject.trim().slice(0, SUBJECT_MAX);
    if (!subject) throw new Error("A group needs a name");
    const json = await this.call("POST", `${this.cfg.waPhoneNumberId}/groups`, {
      subject,
      ...(input.description ? { description: input.description.slice(0, DESCRIPTION_MAX) } : {}),
      join_approval_mode: input.joinApproval ?? "auto_approve",
    });
    // Meta doesn't document the synchronous answer; the group arrives in a group_lifecycle_update webhook.
    const str = (x: unknown) => (typeof x === "string" && x ? x : null);
    return { requestId: str(json.request_id), groupId: str(json.id) ?? str(json.group_id) };
  }

  async inviteLink(groupId: string) {
    return linkOf(await this.call("GET", `${encodeURIComponent(groupId)}/invite_link`));
  }

  async resetInviteLink(groupId: string) {
    return linkOf(await this.call("POST", `${encodeURIComponent(groupId)}/invite_link`, {}));
  }

  async remove(groupId: string) {
    await this.call("DELETE", encodeURIComponent(groupId));
  }
}

function linkOf(json: Record<string, unknown>): string {
  const link = json.invite_link;
  if (typeof link !== "string" || !link.startsWith("https://")) throw new Error("Groups API returned no invite link");
  return link;
}

/** Records calls instead of making them (WA_DRY_RUN, tests). */
export class DryRunWaGroups implements WaGroups {
  calls: { op: string; arg: unknown }[] = [];
  private n = 0;
  async create(input: { subject: string; description?: string; joinApproval?: JoinApproval }) {
    this.calls.push({ op: "create", arg: input });
    return { requestId: `dry-req-${++this.n}`, groupId: null };
  }
  async inviteLink(groupId: string) {
    this.calls.push({ op: "inviteLink", arg: groupId });
    return `https://chat.whatsapp.com/dry-${groupId}`;
  }
  async resetInviteLink(groupId: string) {
    this.calls.push({ op: "resetInviteLink", arg: groupId });
    return `https://chat.whatsapp.com/dry-${groupId}-${++this.n}`;
  }
  async remove(groupId: string) {
    this.calls.push({ op: "remove", arg: groupId });
  }
}

export const makeWaGroups = (cfg: CoreConfig): WaGroups => (cfg.waDryRun ? new DryRunWaGroups() : new GraphWaGroups(cfg));
