import type { Hono } from "hono";
import type { Deps } from "../flows/router";
import { esc, page } from "../admin/html";
import { staticPageHeaders } from "./privacy";

const links = `<p><a href="/privacy">Privacy policy</a> · <a href="/data-deletion">Data deletion</a></p>`;
const contactLine = (email?: string) => (email ? `<p>Contact: <a href="mailto:${esc(email)}">${esc(email)}</a></p>` : "");

/** Public home page: what Preppr is and who runs it (Meta app settings list it as the website). */
export function homeHtml(operator: string, email?: string) {
  const op = esc(operator);
  const body = `
<p>Preppr is a WhatsApp ordering assistant for small home kitchens, run by ${op}.</p>
<h2>For customers</h2>
<p>You order by chatting with your kitchen's own WhatsApp Business number, the same chat as before. Preppr reads the order, confirms it with you, and gives the kitchen its totals and delivery list.</p>
<h2>For kitchens</h2>
<p>The kitchen connects its WhatsApp Business number once, through Meta's Embedded Signup, from its private kitchen page. The owner keeps using the WhatsApp Business app; Preppr answers order messages on the kitchen's behalf.</p>
${links}
${contactLine(email)}`;
  return page(`Preppr · ${operator}`, `<h1>Preppr</h1>`, body);
}

/** `/signup` opened without a signed link: explains where the real link comes from. */
export function signupInfoHtml(operator: string, email?: string) {
  const body = `
<p>Kitchens connect their WhatsApp Business number to Preppr from their kitchen page. The <b>Connect WhatsApp</b> button there opens Meta's signup with a private link that works for 12 hours.</p>
<p>If you run a kitchen and want to use Preppr, contact ${esc(operator)}.</p>
${contactLine(email)}
<p><a href="/">About Preppr</a> · <a href="/privacy">Privacy policy</a></p>`;
  return page(`Connect WhatsApp · Preppr`, `<h1>Connect WhatsApp</h1>`, body);
}

/** GET `/`. No cookies, no scripts. */
export function registerHome(app: Hono, deps: Deps) {
  app.get("/", (c) => {
    staticPageHeaders(c);
    return c.html(homeHtml(deps.cfg.privacyOperator, deps.cfg.privacyEmail));
  });
}
