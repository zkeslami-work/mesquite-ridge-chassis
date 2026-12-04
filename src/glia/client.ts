// The Glia calls the bridge makes, acting as a visitor through Glia's older engagement API.
// Spike S2b ran each one against production on 2026-12-04 (docs/spike-results.md).
//
// Tokens never reach a log or the trace. The optional `log` hook gets the method, the path (which
// holds ids, never tokens), the status and the time taken.

import { WEBHOOK_EVENTS, WEBHOOK_SECRET_HEADER } from "./webhooks.ts";

const VND = "application/vnd.salemove.v1+json";
const TIMEOUT_MS = 15_000;
/** Reuse the 1-hour service token until this long before it ends. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export interface GliaClientOptions {
  apiBase: string;
  siteId: string;
  serviceKeyId: string;
  serviceKeySecret: string;
  queueId: string;
  log?: (entry: { method: string; path: string; status: number; ms: number }) => void;
}

export class GliaError extends Error {
  readonly status: number;
  constructor(method: string, path: string, status: number, detail: string) {
    super(`Glia ${method} ${path} answered ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
  }
}

/** One chat message, from a webhook or the transcript, in the shape the bridge uses. */
export interface GliaChatMessage {
  id: string;
  engagementId: string | null;
  content: string;
  senderType: string;
  senderId: string | null;
  /** Glia's own clock. Webhooks call it `timestamp`, the transcript `created_at`. */
  createdAt: string | null;
  /** Choice buttons a GVA attached, as their labels. */
  options: string[];
}

function optionsOf(attachment: any): string[] {
  if (!attachment || !Array.isArray(attachment.options)) return [];
  return attachment.options.map((o: any) => (typeof o?.text === "string" ? o.text : "")).filter(Boolean);
}

/** The `message` object of an engagement.chat.message webhook. */
export function chatMessageFromWebhook(message: any): GliaChatMessage | null {
  if (!message || typeof message.id !== "string") return null;
  return {
    id: message.id,
    engagementId: typeof message.engagement_id === "string" ? message.engagement_id : null,
    content: typeof message.content === "string" ? message.content : "",
    senderType: typeof message.sender?.type === "string" ? message.sender.type : "",
    senderId: typeof message.sender?.id === "string" ? message.sender.id : null,
    createdAt: typeof message.timestamp === "string" ? message.timestamp : null,
    options: optionsOf(message.attachment),
  };
}

/** One item of GET /engagements/{id}/chat_transcript. */
export function chatMessageFromTranscript(item: any, engagementId: string): GliaChatMessage | null {
  if (!item || typeof item.id !== "string") return null;
  return {
    id: item.id,
    engagementId,
    content: typeof item.message === "string" ? item.message : "",
    senderType: typeof item.sender?.type === "string" ? item.sender.type : "",
    senderId: typeof item.sender?.id === "string" ? item.sender.id : null,
    createdAt: typeof item.created_at === "string" ? item.created_at : null,
    options: optionsOf(item.attachment),
  };
}

export class GliaClient {
  private readonly options: GliaClientOptions;
  private serviceToken: { value: string; renewAt: number } | null = null;

  constructor(options: GliaClientOptions) {
    this.options = { ...options, apiBase: options.apiBase.replace(/\/+$/, "") };
  }

  private async call(method: string, path: string, init: { token?: string; body?: unknown } = {}): Promise<any> {
    const headers: Record<string, string> = { accept: VND };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    let body: string | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["content-type"] = "application/json";
    }
    // A read or an idempotent write is tried twice on a network error or a 5xx. A POST is not,
    // because a second POST could make a second visitor or ticket.
    const attempts = method === "POST" ? 1 : 2;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const started = Date.now();
      let status = 0;
      try {
        const response = await fetch(`${this.options.apiBase}${path}`, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
        status = response.status;
        const text = await response.text();
        this.options.log?.({ method, path, status, ms: Date.now() - started });
        if (status >= 500 && attempt < attempts) continue;
        if (status < 200 || status >= 300) {
          throw new GliaError(method, path, status, errorDetail(text));
        }
        return text ? JSON.parse(text) : null;
      } catch (error) {
        if (error instanceof GliaError) throw error;
        if (status === 0) this.options.log?.({ method, path, status: 0, ms: Date.now() - started });
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async token(): Promise<string> {
    if (this.serviceToken && Date.now() < this.serviceToken.renewAt) return this.serviceToken.value;
    const body = await this.call("POST", "/operator_authentication/tokens", {
      body: { api_key_id: this.options.serviceKeyId, api_key_secret: this.options.serviceKeySecret },
    });
    if (typeof body?.token !== "string") throw new Error("Glia gave no service token");
    const lifetimeMs = (Number(body.expires_in) || 3600) * 1000;
    this.serviceToken = { value: body.token, renewAt: Date.now() + Math.max(lifetimeMs - TOKEN_MARGIN_MS, lifetimeMs / 2) };
    return body.token;
  }

  async createVisitor(): Promise<{ id: string; accessToken: string; secret: string }> {
    const body = await this.call("POST", "/visitors", { token: await this.token(), body: { site_id: this.options.siteId } });
    if (typeof body?.id !== "string" || typeof body?.access_token !== "string") throw new Error("Glia gave no visitor id or token");
    return { id: body.id, accessToken: body.access_token, secret: typeof body.secret === "string" ? body.secret : "" };
  }

  async renewVisitorToken(visitorId: string, secret: string): Promise<string> {
    const body = await this.call("POST", `/visitors/${encodeURIComponent(visitorId)}/token`, { body: { secret } });
    if (typeof body?.access_token !== "string") throw new Error("Glia gave no renewed visitor token");
    return body.access_token;
  }

  /** Puts the visitor in the GVA queue. Glia sends engagement events to `webhookUrl`. */
  async createQueueTicket(visitorToken: string, webhook: { url: string; secret: string }): Promise<{ id: string; state: string }> {
    const body = await this.call("POST", "/queue_tickets", {
      token: visitorToken,
      body: {
        site_id: this.options.siteId,
        media: "text",
        queue_ids: [this.options.queueId],
        source: "visitor_integrator",
        webhooks: [{ url: webhook.url, method: "POST", headers: { [WEBHOOK_SECRET_HEADER]: webhook.secret }, events: WEBHOOK_EVENTS }],
      },
    });
    if (typeof body?.id !== "string") throw new Error("Glia gave no queue ticket id");
    return { id: body.id, state: String(body.state ?? "") };
  }

  async cancelQueueTicket(visitorToken: string, ticketId: string): Promise<void> {
    await this.call("DELETE", `/queue_tickets/${encodeURIComponent(ticketId)}`, { token: visitorToken });
  }

  /** Sends a visitor message. The same message id sent twice makes one message. Returns Glia's timestamp. */
  async sendMessage(visitorToken: string, engagementId: string, messageId: string, content: string): Promise<string | null> {
    const body = await this.call("PUT", `/engagements/${encodeURIComponent(engagementId)}/chat_messages/${encodeURIComponent(messageId)}`, {
      token: visitorToken,
      body: { content },
    });
    return typeof body?.timestamp === "string" ? body.timestamp : null;
  }

  async transcript(visitorToken: string, engagementId: string): Promise<GliaChatMessage[]> {
    const body = await this.call("GET", `/engagements/${encodeURIComponent(engagementId)}/chat_transcript`, { token: visitorToken });
    const items: unknown[] = Array.isArray(body) ? body : [];
    return items.map((item) => chatMessageFromTranscript(item, engagementId)).filter((m): m is GliaChatMessage => m !== null);
  }

  async endEngagement(visitorToken: string, engagementId: string): Promise<void> {
    await this.call("PATCH", `/engagements/${encodeURIComponent(engagementId)}`, { token: visitorToken, body: { action: "end" } });
  }
}

function errorDetail(text: string): string {
  try {
    const parsed = JSON.parse(text);
    const detail = parsed?.error ?? parsed?.message ?? parsed?.errors ?? parsed;
    return JSON.stringify(detail).slice(0, 200);
  } catch {
    return text.slice(0, 200);
  }
}
