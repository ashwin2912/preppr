import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { kv } from "../db/schema";
import type { Deps } from "../inbound/router";
import { esc } from "../web/html";
import { signViewerToken, verifyViewerToken } from "../web/auth";
import { errFields, log } from "../lib/log";
import { seal, unseal } from "../lib/sealed";
import { requestCoexistenceSync } from "../wa/coexistenceSync";
import { notifyOps, sendText } from "../wa/send";
import { signupInfoHtml } from "./home";
import { staticPageHeaders } from "./privacy";
import { ATTEMPT_RE, PAGE_STAGES, cleanDetail, recordStep } from "./trail";

/** Signup links use their own key, so a CHATS link can't open signup and vice versa. */
const signupSecret = (adminSecret: string) => `${adminSecret}:signup`;

export const signSignupToken = (adminSecret: string, owner: string, now: Date) => signViewerToken(signupSecret(adminSecret), owner, now);
export const verifySignupToken = (adminSecret: string, token: string | undefined, now: Date) =>
  verifyViewerToken(signupSecret(adminSecret), token, now);

/** Embedded Signup is on when the Meta app, its Login for Business config, the public URL and the admin secret are all set. */
export const signupEnabled = (cfg: Deps["cfg"]) => Boolean(cfg.metaAppId && cfg.esConfigId && cfg.publicUrl && cfg.adminSecret);

const CompleteSchema = z.object({
  t: z.string(),
  code: z.string().min(1),
  /** Missing when Meta's finish message never reached the page; then read from the token's scopes. */
  waba_id: z.string().regex(/^\d+$/).optional(),
  /** Meta doesn't always send it for a Business app number; then it's looked up on the account. */
  phone_number_id: z.string().regex(/^\d+$/).optional(),
  attempt: z.string().regex(ATTEMPT_RE).optional(),
});

const EventSchema = z.object({
  t: z.string(),
  attempt: z.string().regex(ATTEMPT_RE),
  stage: z.enum(PAGE_STAGES),
  detail: z.unknown().optional(),
});

export type SignupRecord = {
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  /** Business integration token for this WABA (from the code exchange), sealed with ADMIN_SECRET (`readSignupToken`). */
  tokenSealed: string;
  by: string;
  at: string;
  attempt?: string;
};

const TOKEN_PURPOSE = "signup-token";
/** The app secret for the code exchange: the Tech Provider app's when set, else the production app's. */
const exchangeSecret = (cfg: Deps["cfg"]) => cfg.esAppSecret || cfg.waAppSecret;

/** The business token of a finished signup, or null if ADMIN_SECRET changed since. */
export const readSignupToken = (adminSecret: string, rec: SignupRecord) => unseal(adminSecret, TOKEN_PURPOSE, rec.tokenSealed);

/** A failed Graph call, with what Meta support asks for (code, subcode, fbtrace_id). */
export class GraphError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    readonly code: number | null,
    readonly subcode: number | null,
    readonly fbtrace: string | null,
    readonly userMessage: string | null,
    message: string,
  ) {
    super(`Graph ${path} ${status}: ${code ?? ""}${subcode ? `/${subcode}` : ""} ${message}`.trim());
  }
  fields() {
    return { graphPath: this.path, httpStatus: this.status, graphCode: this.code, graphSubcode: this.subcode, fbtrace: this.fbtrace, metaMessage: this.userMessage };
  }
}

async function graph(deps: Deps, path: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init;
  const res = await fetch(`https://graph.facebook.com/${deps.cfg.esGraphVersion}/${path}`, {
    ...rest,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(rest.headers ?? {}) },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = (json.error ?? {}) as { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string; error_user_msg?: string };
    throw new GraphError(path.split("?")[0]!, res.status, err.code ?? null, err.error_subcode ?? null, err.fbtrace_id ?? null, err.error_user_msg ?? null, err.message ?? "");
  }
  return json;
}

/** The account's number when signup didn't name it: its only one, or the only one shared with the Business app. */
async function findPhoneNumberId(deps: Deps, wabaId: string, token: string): Promise<string> {
  const res = await graph(deps, `${wabaId}/phone_numbers?fields=id,is_on_biz_app`, { token });
  const all = (Array.isArray(res.data) ? res.data : []) as { id?: string; is_on_biz_app?: boolean }[];
  const shared = all.filter((n) => n.is_on_biz_app);
  const pick = all.length === 1 ? all[0] : shared.length === 1 ? shared[0] : undefined;
  if (!pick?.id) throw new Error(`can't tell which number was connected (${all.length} on the account)`);
  return pick.id;
}

/** The WABA the business token was granted, from its scopes (when the page never got Meta's finish message). */
async function findWabaId(deps: Deps, token: string): Promise<string> {
  const app = `${deps.cfg.metaAppId}|${exchangeSecret(deps.cfg)}`;
  const res = await graph(deps, `debug_token?${new URLSearchParams({ input_token: token, access_token: app })}`);
  const scopes = ((res.data as { granular_scopes?: { scope?: string; target_ids?: string[] }[] })?.granular_scopes ?? []) as {
    scope?: string;
    target_ids?: string[];
  }[];
  const ids = [...new Set(scopes.filter((s) => s.scope?.startsWith("whatsapp_business")).flatMap((s) => s.target_ids ?? []))];
  if (ids.length !== 1) throw new Error(`can't tell which WhatsApp account was connected (${ids.length} on the token)`);
  return ids[0]!;
}

/** Which step of completeSignup failed, for the trail and the alert. */
export class SignupStepError extends Error {
  constructor(
    readonly step: string,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new SignupStepError(name, e);
  }
}

/**
 * Finish Embedded Signup: swap the one-time code for a business token,
 * subscribe our app to the WABA's webhooks, and save the IDs. Coexistence
 * numbers need no /register step. Each step is recorded on the attempt's trail.
 */
export async function completeSignup(deps: Deps, owner: string, input: z.infer<typeof CompleteSchema>): Promise<SignupRecord> {
  const attempt = input.attempt ?? `srv-${deps.now().getTime()}`;
  const trail = (stage: string, fields: Record<string, unknown> = {}) => recordStep(deps, attempt, owner, "server", stage, fields);

  const token = await step("exchange", async () => {
    const q = new URLSearchParams({ client_id: deps.cfg.metaAppId!, client_secret: exchangeSecret(deps.cfg), code: input.code });
    const tok = await graph(deps, `oauth/access_token?${q}`);
    const t = typeof tok.access_token === "string" ? tok.access_token : "";
    if (!t) throw new Error("Graph oauth/access_token: no access_token in response");
    return t;
  });
  await trail("exchange_ok");

  const wabaId = input.waba_id ?? (await step("waba_lookup", () => findWabaId(deps, token)));
  if (!input.waba_id) await trail("waba_from_token", { wabaId });

  await step("subscribe", () => graph(deps, `${wabaId}/subscribed_apps`, { method: "POST", token }));
  await trail("subscribe_ok", { wabaId });

  const phoneNumberId = input.phone_number_id ?? (await step("phone_lookup", () => findPhoneNumberId(deps, wabaId, token)));

  // Best effort: the number and name, so the owner knows which number got connected.
  let info: Record<string, unknown> = {};
  try {
    info = await graph(deps, `${phoneNumberId}?fields=display_phone_number,verified_name`, { token });
  } catch (e) {
    await trail("lookup_failed", e instanceof GraphError ? e.fields() : errFields(e));
  }

  const now = deps.now();
  const record: SignupRecord = {
    wabaId,
    phoneNumberId,
    displayPhoneNumber: typeof info.display_phone_number === "string" ? info.display_phone_number : null,
    verifiedName: typeof info.verified_name === "string" ? info.verified_name : null,
    tokenSealed: seal(deps.cfg.adminSecret!, TOKEN_PURPOSE, token),
    by: owner,
    at: now.toISOString(),
    attempt,
  };
  await step("save", () =>
    deps.db
      .insert(kv)
      .values({ key: `signup:${phoneNumberId}`, value: record, updatedAt: now })
      .onConflictDoUpdate({ target: kv.key, set: { value: record, updatedAt: now } }),
  );
  await trail("saved", { wabaId, phoneNumberId, number: record.displayPhoneNumber });
  log.info("embedded signup complete", { attempt, wabaId, phoneNumberId, number: record.displayPhoneNumber });

  // Meta allows the contacts + history sync only within 24 h of onboarding: ask now, not when someone remembers.
  // What arrives is kept in raw_webhooks even before this number is configured (`pnpm wa:sync --from-db` replays it).
  // A number not on the Business app is refused; that's harmless.
  for (const r of await requestCoexistenceSync({ graphVersion: deps.cfg.esGraphVersion, phoneNumberId, token })) {
    await trail(r.ok ? "sync_requested" : "sync_refused", { type: r.type, status: r.status, detail: r.detail ?? null });
  }
  return record;
}

const CSS = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--muted:#6b6a66;--line:#e4e2dc;--accent:#1f7a4d;--warn:#b4441f}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecebe6;--muted:#a3a29c;--line:#33322f;--accent:#5cc98d;--warn:#f08a65}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,system-ui,Segoe UI,Roboto,sans-serif}
main{max-width:560px;margin:0 auto;padding:32px 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px}
h1{font-size:20px;margin:0 0 8px}ol{padding-left:20px}li{margin:6px 0}.muted{color:var(--muted);font-size:14px}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:12px 18px;font-size:16px;cursor:pointer;width:100%;margin-top:12px}
button:disabled{opacity:.5}#status{margin-top:14px;white-space:pre-wrap}.err{color:var(--warn)}`;

/** Only this page loads Meta's SDK, so only it gets these hosts in its CSP. */
const signupCsp = (nonce: string) =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://connect.facebook.net`,
    "connect-src 'self' https://*.facebook.com https://connect.facebook.net",
    "frame-src https://*.facebook.com",
    "img-src https://*.facebook.com data:",
    "style-src 'unsafe-inline'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");

function signupPage(cfg: Deps["cfg"], token: string, nonce: string, attempt: string) {
  const conf = JSON.stringify({ appId: cfg.metaAppId, configId: cfg.esConfigId, version: cfg.esGraphVersion, t: token, attempt }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Connect WhatsApp</title><style>${CSS}</style></head>
<body><main><div class="card">
<h1>Connect ${esc(cfg.businessName)}'s WhatsApp</h1>
<p>This connects your WhatsApp Business app number to the ordering bot. Your chats and the app keep working.</p>
<ol>
<li>Tap <b>Connect</b> and log in with Facebook.</li>
<li>Pick your business. If you're shown a list of numbers, don't pick one: choose to add or connect a number.</li>
<li>Type in the number you use in the WhatsApp Business app and confirm on your phone when the WhatsApp Business app asks. Choose to <b>share chat history</b>.</li>
<li>Keep this page open until it says <b>Connected</b>.</li>
</ol>
<p class="muted">Needs WhatsApp Business app 2.24.17 or newer on the phone. This page works for 12 hours. Ref ${esc(attempt)}</p>
<button id="go" disabled>Connect</button>
<div id="status"></div>
</div></main>
<script nonce="${nonce}">
const C = ${conf};
const s = document.getElementById("status"), go = document.getElementById("go");
const REF = "\\nRef " + C.attempt;
const say = (m, err) => { s.textContent = m + (err ? REF : ""); s.className = err ? "err" : ""; };
// Every step goes to the server too (never the code), so a stuck signup can be traced: pnpm wa:signup:status.
const report = (stage, detail) => {
  try { fetch("/signup/event", { method: "POST", keepalive: true, headers: { "content-type": "application/json" },
    body: JSON.stringify({ t: C.t, attempt: C.attempt, stage, detail: detail || {} }) }).catch(() => {}); } catch (e) {}
};
let code = null, ids = null, sent = false, done = false, waitTimer = null;
async function finish(force) {
  if (sent || done || !code || (!ids && !force)) return;
  sent = true; clearTimeout(waitTimer);
  say("Connecting…");
  report("post_start", { has_ids: !!ids });
  try {
    const r = await fetch("/signup/complete", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(Object.assign({ t: C.t, code, attempt: C.attempt }, ids || {})) });
    const j = await r.json().catch(() => ({}));
    report("post_result", { http: r.status, error: j.error || null });
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    done = true;
    say("Connected ✅ " + (j.number || "") + "\\nYou can close this page.");
    go.style.display = "none";
  } catch (e) { sent = false; say("Something went wrong: " + e.message + "\\nSend us a screenshot of this page.", true); }
}
// Both halves are needed: the code (login callback) and the account ids (Meta's finish message).
// If only the code comes, the server finds the account from the code's token.
const waitForOther = () => {
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => {
    report("waiting", { has_code: !!code, has_ids: !!ids });
    if (code && !ids) finish(true);
    else if (ids && !code) say("Meta finished but didn't send the login result. Don't close this page yet; if nothing changes in a minute, send us a screenshot.", true);
  }, 8000);
};
window.addEventListener("error", (ev) => report("js_error", { message: String(ev.message || ""), source: String(ev.filename || "").slice(0, 120), line: ev.lineno || 0 }));
window.addEventListener("pagehide", () => { if (!done && (code || ids)) report("page_hidden", { has_code: !!code, has_ids: !!ids, sent }); });
window.addEventListener("message", (ev) => {
  let host = ""; try { host = new URL(ev.origin).hostname; } catch { return; }
  if (!/(^|\\.)facebook\\.com$/.test(host)) return;
  let d = ev.data;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
  if (!d || d.type !== "WA_EMBEDDED_SIGNUP") return;
  const f = d.data || {};
  report("meta_message", { origin: host, event: String(d.event || ""), version: String(d.version || ""), data_keys: Object.keys(f),
    current_step: f.current_step || null, error_message: f.error_message || null, error_id: f.error_id || null, session_id: f.session_id || null,
    waba_id: f.waba_id || null, messaging_account_ids: f.messaging_account_ids || null, phone_number_id: f.phone_number_id || null });
  if (String(d.event).startsWith("FINISH")) {
    // v5 sends messaging_account_ids; v4 sent waba_id. The server looks up a missing phone_number_id.
    const waba = f.waba_id || (f.messaging_account_ids || [])[0];
    if (!waba) return say("Meta finished without an account id. Send us a screenshot before trying again.", true);
    ids = { waba_id: String(waba) };
    if (f.phone_number_id) ids.phone_number_id = String(f.phone_number_id);
    finish(); waitForOther();
  }
  else if (d.event === "CANCEL") say("Signup was closed before the end" + (f.current_step ? " (at " + f.current_step + ")" : "") + ". Tap Connect to try again.", true);
  else if (d.event === "ERROR") say("Meta reported an error: " + (f.error_message || "unknown"), true);
});
window.fbAsyncInit = () => {
  FB.init({ appId: C.appId, autoLogAppEvents: true, xfbml: false, version: C.version });
  go.disabled = false;
  report("sdk_loaded", {});
};
setTimeout(() => { if (go.disabled) { report("sdk_timeout", {}); say("Facebook didn't load. Turn off ad blockers or try another browser.", true); } }, 15000);
go.onclick = () => {
  say("");
  report("connect_clicked", {});
  FB.login((resp) => {
    const a = resp.authResponse || {};
    report("login_callback", { status: String(resp.status || ""), has_code: !!a.code, has_token: !!a.accessToken, has_ids: !!ids });
    if (a.code) { code = a.code; finish(); waitForOther(); }
    else if (!ids) say("Login was cancelled or didn't finish (" + (resp.status || "no status") + "). Tap Connect to try again.", true);
    else say("Meta finished but login returned no code (" + (resp.status || "no status") + "). Send us a screenshot.", true);
  }, { config_id: C.configId, response_type: "code", override_default_response_type: true,
       extras: { setup: {}, version: "v5" } }); // Without the version Meta runs v4, which can't connect a number from the WhatsApp Business app.
};
report("page_loaded", { ua: navigator.userAgent.slice(0, 200) });
</script>
<script nonce="${nonce}" async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>
</body></html>`;
}

function denyPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Link expired</title><style>${CSS}</style></head><body><main><div class="card"><h1>Link expired</h1>
<p>This link has expired or isn't valid. Open your kitchen page and tap <b>Connect WhatsApp</b> again.</p></div></main></body></html>`;
}

/** `/signup` (Embedded Signup page, signed link from the kitchen page's Connect WhatsApp card), `/signup/event` (the page's step reports) and `/signup/complete`. */
export function registerSignup(app: Hono, deps: Deps) {
  app.get("/signup", async (c) => {
    const t = c.req.query("t");
    if (!t) {
      staticPageHeaders(c);
      return c.html(signupInfoHtml(deps.cfg.privacyOperator, deps.cfg.privacyEmail));
    }
    if (!signupEnabled(deps.cfg)) return c.text("not found", 404);
    const owner = verifySignupToken(deps.cfg.adminSecret!, t, deps.now());
    if (!owner) {
      log.warn("signup link refused (expired or forged)");
      return c.html(denyPage(), 401);
    }
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Robots-Tag", "noindex");
    c.header("X-Content-Type-Options", "nosniff");
    const nonce = randomBytes(16).toString("base64");
    const attempt = randomBytes(9).toString("base64url");
    await recordStep(deps, attempt, owner, "server", "page_served");
    c.header("Content-Security-Policy", signupCsp(nonce));
    return c.html(signupPage(deps.cfg, t!, nonce, attempt));
  });

  app.post("/signup/event", async (c) => {
    if (!signupEnabled(deps.cfg)) return c.text("not found", 404);
    const parsed = EventSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad request" }, 400);
    const owner = verifySignupToken(deps.cfg.adminSecret!, parsed.data.t, deps.now());
    if (!owner) return c.json({ error: "link expired" }, 401);
    const ok = await recordStep(deps, parsed.data.attempt, owner, "page", parsed.data.stage, cleanDetail(parsed.data.detail));
    return c.json({ ok }, ok ? 200 : 429);
  });

  app.post("/signup/complete", async (c) => {
    if (!signupEnabled(deps.cfg)) return c.text("not found", 404);
    const parsed = CompleteSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      log.warn("signup complete: bad request", { issues: parsed.error?.issues.map((i) => i.path.join(".")).join(",") });
      return c.json({ error: "bad request" }, 400);
    }
    const owner = verifySignupToken(deps.cfg.adminSecret!, parsed.data.t, deps.now());
    if (!owner) {
      log.warn("signup complete: link expired", { attempt: parsed.data.attempt });
      return c.json({ error: "link expired" }, 401);
    }
    const attempt = parsed.data.attempt ?? `srv-${deps.now().getTime()}`;
    const input = { ...parsed.data, attempt };
    await recordStep(deps, attempt, owner, "server", "complete_received", { wabaId: input.waba_id ?? null, phoneNumberId: input.phone_number_id ?? null });
    try {
      const rec = await completeSignup(deps, owner, input);
      const label = [rec.verifiedName, rec.displayPhoneNumber].filter(Boolean).join(" ");
      try {
        await sendText(
          { ...deps, out: { prefix: `signup:${rec.phoneNumberId}`, n: 0 } } as Parameters<typeof sendText>[0],
          owner,
          `WhatsApp connected: ${label || rec.phoneNumberId}. Phone number ID ${rec.phoneNumberId}, WABA ${rec.wabaId}.`,
        );
        deps.kick?.();
      } catch (e) {
        log.warn("signup: owner notice failed", errFields(e));
      }
      return c.json({ ok: true, number: label || null, phone_number_id: rec.phoneNumberId, waba_id: rec.wabaId });
    } catch (e) {
      const stepName = e instanceof SignupStepError ? e.step : "unknown";
      const cause = e instanceof SignupStepError ? e.cause : e;
      const fields = { step: stepName, ...(cause instanceof GraphError ? cause.fields() : { error: cause instanceof Error ? cause.message : String(cause) }) };
      await recordStep(deps, attempt, owner, "server", "failed", fields).catch(() => {});
      try {
        await notifyOps(
          { ...deps, out: { prefix: `ops:signup_failed:${attempt}`, n: 0 } } as Parameters<typeof notifyOps>[0],
          "signup_failed",
          `Embedded Signup failed at "${stepName}" (ref ${attempt}, link for ${owner}): ${e instanceof Error ? e.message : String(e)}. Trail: pnpm wa:signup:status ${attempt}`,
          { attempt, ...fields },
        );
        deps.kick?.();
      } catch (err) {
        log.error("embedded signup failed", { attempt, ...fields, notify: String(err) });
      }
      return c.json({ error: e instanceof Error ? e.message : "failed", step: stepName, ref: attempt }, 502);
    }
  });
}
