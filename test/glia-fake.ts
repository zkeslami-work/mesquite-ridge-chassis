// A fake Glia for the bridge tests. It answers the calls the bridge makes and sends webhooks back
// the way production did in spike S2b: engagement.start, then the GVA's greeting, then a reply to
// each visitor message, each as an engagement.chat.message with the same id the transcript shows.

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const GVA_OPERATOR = "gva-operator-1";
export const GREETING = "Hello, I'm your virtual assistant, here to help you with your needs. What can I help you with?";

interface Webhook {
  url: string;
  method: string;
  headers: Record<string, string>;
  events: string[];
}

interface Message {
  id: string;
  content: string;
  senderType: "visitor" | "operator";
  senderId: string | null;
  createdAt: string;
}

interface Engagement {
  id: string;
  visitorId: string;
  ticketId: string;
  operatorId: string;
  webhooks: Webhook[];
  messages: Message[];
  ended: boolean;
}

export interface FakeGlia {
  apiBase: string;
  /** Every call, as "METHOD /path". */
  calls: string[];
  visitorMessages: string[];
  engagements: Map<string, Engagement>;
  tickets: Map<string, { visitorId: string; webhooks: Webhook[]; state: string }>;
  /** The GVA's answer to a visitor message. Null sends nothing. */
  reply: (text: string) => string | null;
  /** When false, a new ticket waits in the queue until accept() or fail(). */
  autoAccept: boolean;
  /** When true, engagement.chat.message webhooks from operators are not sent. The transcript still has them. */
  dropOperatorWebhooks: boolean;
  /** When true, engagement.start is never sent. */
  dropStart: boolean;
  /** The GVA's greeting, or null for a GVA that does not greet. */
  greeting: string | null;
  /**
   * How long after engagement.start the greeting comes. Production greeted in the same second as
   * a message sent right after the start (2026-12-04), so the default is later than the bridge's
   * first send would be if it did not wait.
   */
  greetingDelayMs: number;
  /** Answers the next visitor-token call with 401 once, so the bridge renews the token. */
  expireNextVisitorToken: boolean;
  accept(ticketId: string): Promise<void>;
  fail(ticketId: string, reason: string): Promise<void>;
  operatorSays(engagementId: string, operatorId: string, content: string): Promise<void>;
  transfer(engagementId: string, operatorId: string): Promise<void>;
  end(engagementId: string): Promise<void>;
  onlyEngagement(): Engagement;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeGlia(): Promise<FakeGlia> {
  const tokens = new Map<string, string>(); // visitor token -> visitor id
  const secrets = new Map<string, string>(); // visitor id -> secret
  let clock = Date.parse("2026-12-04T22:00:00Z");
  const now = () => new Date((clock += 1000)).toISOString(); // Glia's clock, one second per step.

  async function send(webhooks: Webhook[], eventType: string, body: Record<string, unknown>): Promise<void> {
    for (const w of webhooks) {
      if (!w.events.includes(eventType)) continue;
      await fetch(w.url, {
        method: w.method,
        headers: { "content-type": "application/json", ...w.headers },
        body: JSON.stringify({ account_id: "account-1", event_type: eventType, event_id: randomUUID(), dispatched_at: new Date().toISOString(), ...body }),
      }).catch(() => {});
    }
  }

  async function addMessage(e: Engagement, senderType: Message["senderType"], senderId: string | null, content: string, id: string = randomUUID()): Promise<Message> {
    const m: Message = { id, content, senderType, senderId, createdAt: now() };
    e.messages.push(m);
    if (senderType === "operator" && fake.dropOperatorWebhooks) return m;
    await send(e.webhooks, "engagement.chat.message", {
      message: {
        id: m.id,
        engagement_id: e.id,
        content: m.content,
        timestamp: m.createdAt,
        sender: senderId ? { type: senderType, id: senderId } : { type: senderType },
        target: senderType === "visitor" ? "operator" : "visitor",
      },
      undelivered_messages: false,
    });
    return m;
  }

  function visitorOf(authorization: string | undefined): string | null {
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    return tokens.get(token) ?? null;
  }

  const fake: FakeGlia = {
    apiBase: "",
    calls: [],
    visitorMessages: [],
    engagements: new Map(),
    tickets: new Map(),
    reply: (text) => `GVA answer to: ${text}`,
    autoAccept: true,
    dropOperatorWebhooks: false,
    dropStart: false,
    greeting: GREETING,
    greetingDelayMs: 150,
    expireNextVisitorToken: false,
    async accept(ticketId) {
      const ticket = fake.tickets.get(ticketId)!;
      ticket.state = "finished";
      const e: Engagement = { id: randomUUID(), visitorId: ticket.visitorId, ticketId, operatorId: GVA_OPERATOR, webhooks: ticket.webhooks, messages: [], ended: false };
      fake.engagements.set(e.id, e);
      if (!fake.dropStart) {
        await send(e.webhooks, "engagement.start", {
          engagement: { id: e.id, visitor_id: e.visitorId, engagement_request_id: ticketId, current_sub_engagement: { operator_id: e.operatorId } },
        });
      }
      if (fake.greeting !== null) {
        await sleep(fake.greetingDelayMs);
        await addMessage(e, "operator", GVA_OPERATOR, fake.greeting);
      }
    },
    async fail(ticketId, reason) {
      const ticket = fake.tickets.get(ticketId)!;
      ticket.state = "finished";
      await send(ticket.webhooks, "engagement.request.failure", { engagement_request: { id: ticketId, visitor_id: ticket.visitorId, fail_reason: reason } });
    },
    async operatorSays(engagementId, operatorId, content) {
      await addMessage(fake.engagements.get(engagementId)!, "operator", operatorId, content);
    },
    async transfer(engagementId, operatorId) {
      const e = fake.engagements.get(engagementId)!;
      const previous = e.operatorId;
      e.operatorId = operatorId;
      await send(e.webhooks, "engagement.transfer", {
        engagement: { id: e.id, visitor_id: e.visitorId, previous_sub_engagement: { operator_id: previous }, current_sub_engagement: { operator_id: operatorId } },
      });
    },
    async end(engagementId) {
      const e = fake.engagements.get(engagementId)!;
      e.ended = true;
      await send(e.webhooks, "engagement.end", { engagement: { id: e.id, visitor_id: e.visitorId, end_reason: "operator_hung_up" } });
    },
    onlyEngagement() {
      const all = [...fake.engagements.values()];
      if (all.length !== 1) throw new Error(`Expected one engagement, found ${all.length}`);
      return all[0]!;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;
    const method = req.method ?? "GET";
    fake.calls.push(`${method} ${path}`);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const json = (status: number, value?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? "" : JSON.stringify(value));
    };
    const visitorCall = /^\/(queue_tickets|engagements)\b/.test(path);
    if (visitorCall && fake.expireNextVisitorToken) {
      fake.expireNextVisitorToken = false;
      return json(401, { error: "token expired" });
    }
    const visitorId = visitorOf(req.headers.authorization);

    if (method === "POST" && path === "/operator_authentication/tokens") return json(200, { token: "service-token", expires_in: 3600 });
    if (method === "POST" && path === "/visitors") {
      if (req.headers.authorization !== "Bearer service-token") return json(401);
      const id = randomUUID();
      const token = `visitor-token-${randomUUID()}`;
      tokens.set(token, id);
      secrets.set(id, `secret-${id}`);
      return json(200, { id, access_token: token, secret: secrets.get(id) });
    }
    const renew = path.match(/^\/visitors\/([^/]+)\/token$/);
    if (method === "POST" && renew) {
      if (secrets.get(renew[1]!) !== body.secret) return json(401);
      const token = `visitor-token-${randomUUID()}`;
      tokens.set(token, renew[1]!);
      return json(200, { access_token: token });
    }
    if (!visitorId) return json(401, { error: "unauthorized" });

    if (method === "POST" && path === "/queue_tickets") {
      const id = randomUUID();
      fake.tickets.set(id, { visitorId, webhooks: body.webhooks ?? [], state: "enqueued" });
      json(201, { id, state: "enqueued" });
      if (fake.autoAccept) {
        await sleep(30);
        await fake.accept(id);
      }
      return;
    }
    const ticket = path.match(/^\/queue_tickets\/([^/]+)$/);
    if (method === "DELETE" && ticket) {
      const t = fake.tickets.get(ticket[1]!);
      if (t) t.state = "canceled";
      return json(204);
    }
    const chat = path.match(/^\/engagements\/([^/]+)\/chat_messages\/([^/]+)$/);
    if (method === "PUT" && chat) {
      const e = fake.engagements.get(chat[1]!);
      if (!e || e.visitorId !== visitorId) return json(404);
      if (e.messages.some((m) => m.id === chat[2])) return json(200, { id: chat[2], status: "sent" }); // Same id, one message.
      fake.visitorMessages.push(body.content);
      const createdAt = new Date(clock + 1000).toISOString();
      json(200, { id: chat[2], engagement_id: e.id, content: body.content, status: "sent", timestamp: createdAt });
      await addMessage(e, "visitor", null, body.content, chat[2]);
      const answer = fake.reply(body.content);
      if (answer !== null) {
        await sleep(30);
        await addMessage(e, "operator", e.operatorId, answer);
      }
      return;
    }
    const transcript = path.match(/^\/engagements\/([^/]+)\/chat_transcript$/);
    if (method === "GET" && transcript) {
      const e = fake.engagements.get(transcript[1]!);
      if (!e || e.visitorId !== visitorId) return json(404);
      return json(
        200,
        e.messages.map((m) => ({ id: m.id, message: m.content, created_at: m.createdAt, type: "user", sender: m.senderId ? { type: m.senderType, id: m.senderId } : { type: m.senderType } })),
      );
    }
    const engagement = path.match(/^\/engagements\/([^/]+)$/);
    if (method === "PATCH" && engagement && body.action === "end") {
      const e = fake.engagements.get(engagement[1]!);
      if (!e) return json(404);
      json(200);
      e.ended = true;
      await send(e.webhooks, "engagement.end", { engagement: { id: e.id, visitor_id: e.visitorId, end_reason: "visitor_hung_up" } });
      return;
    }
    return json(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
