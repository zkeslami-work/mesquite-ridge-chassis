// A small trace view for building and demos. Protected with HTTP basic auth: any username, and the
// CONSOLE_TOKEN as the password. It shows request metadata and conversation events, never Session
// JWTs or tokens.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "./config.ts";
import { eventToJson } from "./poppy/conversations.ts";
import type { Store } from "./store.ts";

export function consoleAuthorized(config: Config, req: IncomingMessage): boolean {
  if (!config.consoleToken) return false;
  const value = req.headers.authorization ?? "";
  const match = value.match(/^Basic\s+(.+)$/i);
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  const a = Buffer.from(password);
  const b = Buffer.from(config.consoleToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function consoleData(store: Store): Record<string, unknown> {
  return { conversations: store.listConversations(50), trace: store.recentTrace(200) };
}

/** The bridge's link for a conversation and the Glia webhooks for it. Never the visitor token or secret. */
function gliaData(store: Store, id: string): Record<string, unknown> | null {
  const link = store.gliaLink(id);
  if (!link) return null;
  return {
    visitor_id: link.visitor_id,
    queue_ticket_id: link.queue_ticket_id,
    engagement_id: link.engagement_id,
    operator_id: link.operator_id,
    status: link.status,
    greeting: link.greeting,
    first_sent_at: link.first_sent_at,
    webhooks: store.gliaEvents({ visitorId: link.visitor_id }).map((e) => ({ received_at: e.received_at, event_type: e.event_type, payload: JSON.parse(e.payload_json) })),
  };
}

export function conversationData(store: Store, id: string): Record<string, unknown> | null {
  const conversation = store.getConversation(id);
  if (!conversation) return null;
  return { conversation, events: store.eventsAfter(id, 0, 10_000).map(eventToJson), glia: gliaData(store, id) };
}

export function consolePage(store: Store, selected: string | null): string {
  const trace = store.recentTrace(200);
  const conversations = store.listConversations(50);
  const detail = selected ? conversationData(store, selected) : null;
  const rows = trace
    .map(
      (t) =>
        `<tr><td>${escapeHtml(t.ts.slice(11, 19))}</td><td>${escapeHtml(t.kind)}</td><td>${escapeHtml(t.method)} ${escapeHtml(t.path)}</td><td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.client_id)}</td><td>${escapeHtml(t.user_tag)}</td><td>${escapeHtml(t.poppy_version)}</td><td>${escapeHtml(t.poppy_extensions)}</td><td class="ua">${escapeHtml(t.user_agent)}</td><td>${escapeHtml(t.detail)}</td></tr>`,
    )
    .join("");
  const convRows = conversations
    .map(
      (c) =>
        `<tr><td><a href="/console?c=${encodeURIComponent(c.id)}">${escapeHtml(c.id)}</a></td><td>${escapeHtml(c.created_at.slice(0, 19))}</td><td>${escapeHtml(c.client_id)}</td><td>${c.closed ? "closed" : "open"}</td><td>${escapeHtml(c.handoff)}/${escapeHtml(c.responder)}</td><td>${escapeHtml(c.account_id)}</td></tr>`,
    )
    .join("");
  const eventsHtml = detail
    ? `<h2>Conversation ${escapeHtml(selected)}</h2><pre>${escapeHtml(JSON.stringify(detail.events, null, 2))}</pre>` +
      (detail.glia ? `<h2>Glia side</h2><pre>${escapeHtml(JSON.stringify(detail.glia, null, 2))}</pre>` : "")
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mesquite Ridge console</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="15">
<style>
body{font-family:ui-monospace,Menlo,monospace;font-size:12px;margin:1rem;color:#1d1d1f;background:#fafafa}
table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}td,th{border:1px solid #ddd;padding:3px 5px;text-align:left;vertical-align:top}
th{background:#eee}.ua{max-width:22rem;overflow-wrap:anywhere}pre{background:#fff;border:1px solid #ddd;padding:.75rem;overflow:auto}
</style></head><body>
<h1>Mesquite Ridge console</h1>
<p>Refreshes every 15 seconds. Session JWTs and tokens are never shown or stored.</p>
${eventsHtml}
<h2>Conversations</h2><table><tr><th>id</th><th>created</th><th>client_id</th><th>status</th><th>handoff/responder</th><th>account</th></tr>${convRows}</table>
<h2>Recent requests</h2><table><tr><th>time</th><th>kind</th><th>request</th><th>status</th><th>client_id</th><th>user</th><th>Poppy-Version</th><th>Poppy-Extensions</th><th>user agent</th><th>detail</th></tr>${rows}</table>
</body></html>`;
}
