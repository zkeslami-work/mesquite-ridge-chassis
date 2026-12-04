// Routes every request. One service serves the website, the discovery documents, the Poppy
// conversation endpoint, the tasks endpoint and the console (plan: "one host for everything").

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.ts";
import { consoleAuthorized, consoleData, consolePage, conversationData } from "./console.ts";
import { isGliaEventSink } from "./glia/bridge.ts";
import { parseGliaEvent, WEBHOOK_SECRET_HEADER, webhookAuthorized } from "./glia/webhooks.ts";
import { header, HttpError, readJsonBody, sendJson, sendText } from "./http.ts";
import { ConversationService, parseWait, type CompanyAgent } from "./poppy/conversations.ts";
import type { JsonFetcher } from "./poppy/metadata.ts";
import { SessionVerifier, type VerifiedSession } from "./poppy/session.ts";
import { helpPageHtml, poppyDocument, tasksDocument } from "./site/discovery.ts";
import type { Store } from "./store.ts";

export interface AppDeps {
  config: Config;
  store: Store;
  fetchJson: JsonFetcher;
  agent: CompanyAgent;
  publicDir?: string;
}

export interface App {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  conversations: ConversationService;
}

function userTag(userId: string): string {
  // A short hash, so the trace can group a User's requests without storing the User ID itself.
  return createHash("sha256").update(userId).digest("base64url").slice(0, 8);
}

export function createApp(deps: AppDeps): App {
  const { config, store } = deps;
  const publicDir = deps.publicDir ?? join(process.cwd(), "public");
  const verifier = new SessionVerifier(config, store, deps.fetchJson);
  const conversations = new ConversationService(config, store, deps.agent);
  const conversationPath = /^\/poppy\/conversations\/([A-Za-z0-9_-]{1,256})\/(messages|events|handoff|handoff\/cancel|close)$/;

  async function verify(req: IncomingMessage, pathname: string): Promise<{ session: VerifiedSession; accountId: string | null }> {
    const authorization = header(req, "authorization");
    if (authorization) {
      // M1 has no issuer, so no access token can be valid yet. M3 replaces this with token validation.
      throw new HttpError(401, { error: "invalid_token" }, { "www-authenticate": 'Bearer error="invalid_token"' });
    }
    const session = await verifier.verify({
      method: req.method ?? "GET",
      pathname,
      sessionHeader: header(req, "poppy-session"),
      poppyVersion: header(req, "poppy-version"),
      poppyExtensions: header(req, "poppy-extensions"),
    });
    return { session, accountId: null };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", config.publicOrigin);
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const userAgent = header(req, "user-agent") ?? null;
    let session: VerifiedSession | null = null;
    let conversationId: string | null = null;
    let status = 500;
    let detail: string | null = null;

    const traceKind = pathname.startsWith("/.well-known/")
      ? "discovery"
      : pathname.startsWith("/poppy/")
        ? "poppy"
        : pathname.startsWith("/dev/")
          ? "dev"
          : pathname.startsWith("/glia/")
            ? "glia"
            : null;

    try {
      // Discovery (section 3). No Session header on these requests.
      if (method === "GET" && pathname === "/.well-known/poppy.json") {
        status = 200;
        return sendJson(res, 200, poppyDocument(config, conversations.agentDescription), { "cache-control": "public, max-age=300" });
      }
      if (method === "GET" && (pathname === "/.well-known/oauth-protected-resource" || pathname.startsWith("/.well-known/oauth-authorization-server"))) {
        status = 404; // No issuer yet: 404 here means signed-out Sessions only (3.2).
        return sendJson(res, 404, { error: "not_found" });
      }

      // Conversations (section 8).
      if (pathname === "/poppy/conversations" && method === "POST") {
        const verified = await verify(req, pathname);
        session = verified.session;
        const { value } = await readJsonBody(req);
        const accepted = conversations.start(session, verified.accountId, pathname, value);
        conversationId = accepted.conversationId;
        status = accepted.status;
        return respondAccepted(res, url, session, verified.accountId, accepted);
      }
      const match = pathname.match(conversationPath);
      if (match) {
        const [, id, action] = match;
        conversationId = id;
        const expectedMethod = action === "events" ? "GET" : "POST";
        if (method !== expectedMethod) throw new HttpError(405, { error: "invalid_request", error_description: `Use ${expectedMethod}` });
        const verified = await verify(req, pathname);
        session = verified.session;
        if (action === "events") {
          const wait = parseWait(url.searchParams.get("wait"), config.maxWaitSeconds);
          const body = await conversations.read(session, verified.accountId, id, url.searchParams.get("cursor"), wait);
          status = 200;
          return sendJson(res, 200, body);
        }
        const { value } = await readJsonBody(req);
        const accepted =
          action === "messages"
            ? conversations.message(session, verified.accountId, id, pathname, value)
            : action === "close"
              ? conversations.close(session, verified.accountId, id, pathname, value)
              : conversations.handoff(session, verified.accountId, id, pathname, value, action === "handoff/cancel");
        status = accepted.status;
        return respondAccepted(res, url, session, verified.accountId, accepted);
      }

      // Tasks (section 9). Same response for every Session, verified anyway.
      if (method === "GET" && pathname === "/poppy/tasks") {
        const verified = await verify(req, pathname);
        session = verified.session;
        status = 200;
        return sendJson(res, 200, tasksDocument(config), { "cache-control": "public, max-age=300" });
      }

      // Glia engagement webhooks, from the older engagement API. Queue tickets register this URL with
      // the secret header, and engagement.start is the only place Glia gives a new engagement's id.
      if (pathname === "/glia/webhooks" && method === "POST") {
        if (!config.gliaWebhookSecret) {
          status = 404;
          return sendJson(res, 404, { error: "not_found" });
        }
        if (!webhookAuthorized(config.gliaWebhookSecret, header(req, WEBHOOK_SECRET_HEADER))) {
          status = 401;
          detail = "webhook secret missing or wrong";
          return sendJson(res, 401, { error: "unauthorized" });
        }
        const { value } = await readJsonBody(req);
        const event = parseGliaEvent(value);
        const stored = store.addGliaEvent(event);
        // Glia may send an event again. Only the first copy reaches the bridge.
        if (stored && isGliaEventSink(deps.agent)) {
          try {
            deps.agent.handleGliaEvent(conversations, event);
          } catch (error) {
            console.error(`[bridge] ${event.event_type} failed:`, error instanceof Error ? error.message : error);
          }
        }
        status = 200;
        detail = stored ? event.event_type : `${event.event_type} (repeat)`;
        return sendJson(res, 200, { ok: true });
      }

      // Stored Glia events, read by the spike scripts. Needs the console password.
      if (method === "GET" && pathname === "/dev/glia-events") {
        if (!consoleAuthorized(config, req)) {
          status = 401;
          return sendText(res, 401, "Needs the CONSOLE_TOKEN as the password.", "text/plain", { "www-authenticate": 'Basic realm="console"' });
        }
        const rows = store.gliaEvents({
          visitorId: url.searchParams.get("visitor_id") ?? undefined,
          engagementId: url.searchParams.get("engagement_id") ?? undefined,
          afterSeq: Number(url.searchParams.get("after") ?? 0) || 0,
        });
        status = 200;
        return sendJson(res, 200, {
          events: rows.map((r) => ({
            seq: r.seq,
            event_id: r.event_id,
            received_at: r.received_at,
            event_type: r.event_type,
            engagement_id: r.engagement_id,
            visitor_id: r.visitor_id,
            payload: JSON.parse(r.payload_json),
          })),
        });
      }

      // The validator's test Personal Agent identity, for scripted tests (plan: Verification 3).
      if (method === "GET" && (pathname === "/dev/test-pa/agent.json" || pathname === "/dev/test-pa/jwks.json")) {
        const isAgent = pathname.endsWith("agent.json");
        const inline = isAgent ? config.testPaAgentJson : config.testPaJwksJson;
        const file = config.testPaDir ? join(config.testPaDir, isAgent ? "agent.json" : "jwks.json") : "";
        const text = inline || (file && existsSync(file) ? readFileSync(file, "utf8") : "");
        if (text) {
          if (/"(d|p|q|dp|dq|qi)"\s*:/.test(text)) throw new Error("The test PA files must hold public keys only");
          status = 200;
          return sendText(res, 200, text, "application/json");
        }
      }

      // Console.
      if (method === "GET" && (pathname === "/console" || pathname.startsWith("/console/"))) {
        if (!consoleAuthorized(config, req)) {
          status = 401;
          return sendText(res, 401, "Console needs the CONSOLE_TOKEN as the password.", "text/plain", { "www-authenticate": 'Basic realm="console"' });
        }
        status = 200;
        if (pathname === "/console/api") return sendJson(res, 200, consoleData(store));
        const c = pathname.match(/^\/console\/api\/conversations\/([A-Za-z0-9_-]+)$/);
        if (c) {
          const data = conversationData(store, c[1]);
          return data ? sendJson(res, 200, data) : sendJson(res, (status = 404), { error: "not_found" });
        }
        return sendText(res, 200, consolePage(store, url.searchParams.get("c")), "text/html; charset=utf-8");
      }

      // Website. These pages also answer HEAD, which uptime monitors send. Node drops the body
      // of a HEAD response on its own.
      const read = method === "GET" || method === "HEAD";
      if (read && pathname === "/healthz") {
        status = 200;
        return sendJson(res, 200, { ok: true });
      }
      if (read && (pathname === "/" || pathname === "/index.html")) {
        status = 200;
        return sendText(res, 200, readFileSync(join(publicDir, "index.html"), "utf8"), "text/html; charset=utf-8");
      }
      const help = pathname.match(/^\/help\/([a-z-]+)$/);
      if (read && help) {
        const html = helpPageHtml(help[1]);
        if (html) {
          status = 200;
          return sendText(res, 200, html, "text/html; charset=utf-8");
        }
      }

      status = 404;
      return sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof HttpError) {
        status = error.status;
        detail = String(error.body.error_description ?? error.body.error);
        return sendJson(res, error.status, error.body, error.headers);
      }
      console.error("[app] unhandled error:", error);
      status = 500;
      detail = (error as Error).message;
      return sendJson(res, 500, { error: "server_error" });
    } finally {
      if (traceKind) {
        try {
          store.trace({
            kind: traceKind,
            method,
            path: pathname,
            status,
            client_id: session?.clientId ?? null,
            user_tag: session ? userTag(session.userId) : null,
            conversation_id: conversationId,
            poppy_version: header(req, "poppy-version") ?? null,
            poppy_extensions: header(req, "poppy-extensions") ?? null,
            user_agent: userAgent,
            detail,
          });
        } catch (traceError) {
          console.error("[app] trace failed:", traceError);
        }
      }
    }
  }

  async function respondAccepted(
    res: ServerResponse,
    url: URL,
    session: VerifiedSession,
    accountId: string | null,
    accepted: { status: number; conversationId: string },
  ): Promise<void> {
    const waitParam = url.searchParams.get("wait");
    if (waitParam === null) return sendJson(res, accepted.status, { conversation_id: accepted.conversationId });
    // A POST with `wait` responds as a read from `cursor`, keeping its 201 or 202 status (8.3).
    const wait = parseWait(waitParam, config.maxWaitSeconds);
    const body = await conversations.read(session, accountId, accepted.conversationId, url.searchParams.get("cursor"), wait);
    return sendJson(res, accepted.status, body);
  }

  return { handle, conversations };
}
