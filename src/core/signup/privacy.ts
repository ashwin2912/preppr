import type { Context, Hono } from "hono";
import type { Deps } from "../inbound/router";
import { esc, page } from "../web/html";

/** Date shown on the policy; bump when the text changes. */
export const PRIVACY_UPDATED = "2026-12-19";

/** Public privacy policy and data deletion instructions (Meta app settings need both URLs). */
export function privacyHtml(operator: string, email?: string) {
  const op = esc(operator);
  const contact = email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : "the kitchen you order from";
  const body = `
<p class="muted">Last updated ${PRIVACY_UPDATED}</p>
<p>${op} runs an ordering assistant for small home kitchens on WhatsApp. Customers order by chatting with the kitchen's WhatsApp Business number or on the kitchen's order page; the kitchen owner manages menus and orders. This page explains what we store and how to have it deleted.</p>
<h2>What we store</h2>
<ul>
<li><b>Customers:</b> name, WhatsApp phone number, delivery address and notes you give us, your orders, payments the kitchen records, and the messages you exchange with the kitchen's WhatsApp number.</li>
<li><b>Kitchens:</b> the owner's name and phone number, menus, dishes and prices, and the WhatsApp Business account and phone number IDs from Meta. The access token Meta issues to connect the number is stored encrypted.</li>
<li><b>Shopify stores that turn on order alerts:</b> the staff phone numbers that get alerts, their messages with us, and the alerts (order number, items and total). Shopify's notice to us also contains shopper details; we do not save those.</li>
<li><b>Teams that schedule shifts with us:</b> each team member's name, phone number and role, their shifts and answers, and their messages with us.</li>
<li>Technical logs (request times, errors) without message text.</li>
</ul>
<h2>Why</h2>
<p>Only to take and confirm orders, send the kitchen's daily menu to customers who asked for it, give the kitchen its order totals and delivery list, tell a store's staff about new orders, send team members their shifts and reminders, and keep track of what is owed. We do not sell data, show ads, or use it for anything else.</p>
<h2>Who processes it</h2>
<p>The kitchen you order from sees your details and orders. We use service providers to run the service: Meta (WhatsApp Business Platform), our hosting and database providers, a language model provider that reads order messages to understand what was ordered, if the business turns on an automatic assistant, the service that runs it (it gets your message, name and phone number to write an answer), and, if the kitchen turns it on, Google Sheets in the kitchen's own account. Error reports go to an error tracker without message text.</p>
<h2>How long we keep it</h2>
<p>As long as the kitchen uses the service. When a kitchen stops, or when you ask, we delete the data within 30 days, except records a kitchen must keep by law.</p>
<h2 id="deletion">Deleting your data</h2>
<p>Send a message to ${contact} with the phone number you used and ask for deletion. We confirm within 30 days. A kitchen that disconnects its WhatsApp number from ${op} can ask the same way; its access token is removed right away.</p>
<h2>Contact</h2>
<p>${contact}</p>`;
  return page(`Privacy policy · ${operator}`, `<h1>Privacy policy</h1>`, body);
}

/** Headers for the public, script-free pages (`/`, `/privacy`, `/signup` without a link). */
export function staticPageHeaders(c: Context) {
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  c.header("Cache-Control", "public, max-age=3600");
}

/** GET /privacy (and /data-deletion, the same page at the deletion section). No cookies, no scripts. */
export function registerPrivacy(app: Hono, deps: Deps) {
  const send = (c: Context) => {
    staticPageHeaders(c);
    return c.html(privacyHtml(deps.cfg.privacyOperator, deps.cfg.privacyEmail));
  };
  app.get("/privacy", send);
  app.get("/data-deletion", (c) => c.redirect("/privacy#deletion", 302));
}
