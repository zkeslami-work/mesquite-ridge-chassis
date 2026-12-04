// The bridge (M2): a CompanyAgent that hands each PAP conversation to a GVA on Glia.
//
// One PAP conversation gets one Glia visitor and one engagement, through Glia's older engagement
// API (docs/architecture.md, "How the bridge maps PAP to Glia", has the table and the decisions).
// Replies come back as webhooks to /glia/webhooks. While a turn waits, the bridge also reads the
// transcript, because Glia documents no webhook retries. Both carry the same message id, so each
// message is added once.

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AGENT_DESCRIPTION } from "../agents/description.ts";
import { gliaConfigured, type Config } from "../config.ts";
import type { CompanyAgent, CompanyMessageInput, ConversationApi, PaMessage } from "../poppy/conversations.ts";
import type { ConversationRow, GliaEventRow, GliaLinkRow, Store } from "../store.ts";
import { chatMessageFromWebhook, GliaClient, GliaError, type GliaChatMessage } from "./client.ts";

export const HANDOFF_TEXT = "I'd like to talk to a person, please.";
const AGENT_AUTHOR = { type: "agent", name: "Mesquite Ridge virtual assistant" } as const;
const HUMAN_AUTHOR = { type: "human", name: "Mesquite Ridge staff" } as const;
const UNREACHABLE_TEXT = "Sorry, we couldn't reach our assistant just now. Please try again.";
const NO_START_TEXT = "Sorry, our assistant didn't pick up this chat. Please start a new conversation and try again.";
const NO_ONE_TEXT = "Sorry, no one at Mesquite Ridge could take this chat right now. Please try again later.";

/** The Glia calls the bridge uses. The tests swap in a client pointed at a fake Glia. */
export type GliaCalls = Pick<
  GliaClient,
  "createVisitor" | "renewVisitorToken" | "createQueueTicket" | "cancelQueueTicket" | "sendMessage" | "transcript" | "endEngagement"
>;

export interface GliaAgentOptions {
  store: Store;
  client: GliaCalls;
  webhookUrl: string;
  webhookSecret: string;
  gvaOperatorIds: string[];
  /** How often a waiting turn reads the transcript. Default 2 s. */
  pollMs?: number;
  /** A turn ends once the reply has been quiet this long. Default 3 s, a guess to catch replies sent in parts. */
  quietMs?: number;
  /** A turn with no reply ends after this long. A later reply is still added. Default 45 s. */
  replyTimeoutMs?: number;
  /** How long to wait for engagement.start before giving up. Default 60 s. */
  startTimeoutMs?: number;
  /**
   * How long to wait for the GVA's greeting before the first message. Default 8 s. A GVA that does
   * not greet costs this much once per conversation.
   */
  greetingTimeoutMs?: number;
}

/** What the webhook route passes on after storing an event the first time. */
export interface GliaEventSink {
  handleGliaEvent(api: ConversationApi, event: Pick<GliaEventRow, "event_type" | "engagement_id" | "visitor_id" | "payload_json">): void;
}

export function isGliaEventSink(agent: unknown): agent is GliaEventSink {
  return typeof (agent as GliaEventSink | null)?.handleGliaEvent === "function";
}

/** A UUID made from the conversation and the PAP request id, so a retried send makes one message. */
export function gliaMessageId(conversationId: string, requestId: string): string {
  const h = createHash("sha256").update(`${conversationId}\n${requestId}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A turn waiting for the GVA. Replies in it carry `as_of_request`. */
interface Turn {
  requestId: string;
  lastReplyAt: number | null;
}

export class GliaAgent implements CompanyAgent, GliaEventSink {
  readonly description = AGENT_DESCRIPTION;
  private readonly store: Store;
  private readonly client: GliaCalls;
  private readonly webhook: { url: string; secret: string };
  private readonly gva: Set<string>;
  private readonly pollMs: number;
  private readonly quietMs: number;
  private readonly replyTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly greetingTimeoutMs: number;
  private readonly signals = new EventEmitter();
  private readonly turns = new Map<string, Turn>();
  /** Conversations whose GVA greeting has arrived and been dropped. */
  private readonly greeted = new Set<string>();

  constructor(options: GliaAgentOptions) {
    this.store = options.store;
    this.client = options.client;
    this.webhook = { url: options.webhookUrl, secret: options.webhookSecret };
    this.gva = new Set(options.gvaOperatorIds);
    this.pollMs = options.pollMs ?? 2_000;
    this.quietMs = options.quietMs ?? 3_000;
    this.replyTimeoutMs = options.replyTimeoutMs ?? 45_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 60_000;
    this.greetingTimeoutMs = options.greetingTimeoutMs ?? 8_000;
    this.signals.setMaxListeners(1000);
  }

  // CompanyAgent. Each handler runs in the order requests were accepted (8.3), and `working` stays
  // true until it returns.

  async handleMessage(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; message: PaMessage }): Promise<void> {
    const text = input.message.text?.trim();
    // A message with only context or data says nothing a GVA can read. No reply needed (8.4).
    if (!text) return;
    await this.inTurn(conversation.id, input.requestId, async (turn) => {
      const link = await this.engaged(api, conversation.id, "drop");
      if (link) await this.sendAndWait(api, link, turn, text);
    });
  }

  async handleDirectOpen(api: ConversationApi, conversation: ConversationRow, input: { requestId: string }): Promise<void> {
    // The Company speaks first (8.10), so the GVA's greeting is the reply.
    await this.inTurn(conversation.id, input.requestId, async (turn) => {
      if (await this.engaged(api, conversation.id, "forward")) await this.waitForReplies(api, conversation.id, turn);
    });
  }

  async handleHandoff(api: ConversationApi, conversation: ConversationRow, input: { requestId: string }): Promise<void> {
    if (conversation.handoff === "pending" || conversation.responder === "human") return; // Changes nothing (8.9).
    api.setState(conversation.id, { handoff: "pending" });
    await this.inTurn(conversation.id, input.requestId, async (turn) => {
      const link = await this.engaged(api, conversation.id, "drop");
      if (link) await this.sendAndWait(api, link, turn, HANDOFF_TEXT);
    });
    // The GVA answered without a transfer, so no person is coming. Its reply says why (8.9).
    const after = api.get(conversation.id);
    if (after && !after.closed && after.handoff === "pending" && after.responder === "agent") api.setState(conversation.id, { handoff: "none" });
  }

  async handleHandoffCancel(api: ConversationApi, conversation: ConversationRow): Promise<void> {
    // A transfer that already happened stays. Glia has no visitor-side call to undo it.
    if (conversation.handoff === "pending") api.setState(conversation.id, { handoff: "none" });
  }

  async handleClose(_api: ConversationApi, conversation: ConversationRow): Promise<void> {
    const link = this.store.gliaLink(conversation.id);
    this.greeted.delete(conversation.id);
    this.wake(conversation.id);
    if (!link || link.status === "ended" || link.status === "failed") return;
    // Mark it ended first, so the engagement.end webhook that follows changes nothing.
    this.store.updateGliaLink(conversation.id, { status: "ended" });
    try {
      if (link.status === "engaged" && link.engagement_id) {
        await this.withVisitorToken(conversation.id, (token, l) => this.client.endEngagement(token, l.engagement_id!));
      } else if (link.queue_ticket_id) {
        await this.withVisitorToken(conversation.id, (token, l) => this.client.cancelQueueTicket(token, l.queue_ticket_id!));
      }
    } catch (error) {
      console.error(`[bridge] could not end the Glia side of ${conversation.id}:`, errorText(error));
    }
  }

  // Webhooks, passed on by the /glia/webhooks route after it stores each event once.

  handleGliaEvent(api: ConversationApi, event: Pick<GliaEventRow, "event_type" | "engagement_id" | "visitor_id" | "payload_json">): void {
    const payload = JSON.parse(event.payload_json) as Record<string, any>;
    switch (event.event_type) {
      case "engagement.start": {
        const link = event.visitor_id ? this.store.gliaLinkByVisitor(event.visitor_id) : undefined;
        if (!link || !event.engagement_id) return;
        const operatorId = str(payload.engagement?.current_sub_engagement?.operator_id);
        if (link.status === "queued") {
          this.store.updateGliaLink(link.conversation_id, { engagement_id: event.engagement_id, operator_id: operatorId, status: "engaged" });
        } else if (link.status === "ended") {
          // The PAP side closed while the visitor waited in the queue. End this engagement too.
          const engagementId = event.engagement_id;
          void this.withVisitorToken(link.conversation_id, (token) => this.client.endEngagement(token, engagementId)).catch((error) =>
            console.error(`[bridge] could not end a late engagement for ${link.conversation_id}:`, errorText(error)),
          );
        }
        this.wake(link.conversation_id);
        return;
      }
      case "engagement.chat.message": {
        const message = chatMessageFromWebhook(payload.message);
        const link = message?.engagementId ? this.store.gliaLinkByEngagement(message.engagementId) : undefined;
        if (message && link) this.deliver(api, link.conversation_id, message);
        return;
      }
      case "engagement.transfer": {
        const link = event.engagement_id ? this.store.gliaLinkByEngagement(event.engagement_id) : undefined;
        if (!link) return;
        const operatorId = str(payload.engagement?.current_sub_engagement?.operator_id);
        this.store.updateGliaLink(link.conversation_id, { operator_id: operatorId });
        if (operatorId && !this.gva.has(operatorId)) api.setState(link.conversation_id, { responder: "human", handoff: "none" });
        else api.setState(link.conversation_id, { responder: "agent" });
        this.wake(link.conversation_id);
        return;
      }
      case "engagement.end": {
        const link = event.engagement_id ? this.store.gliaLinkByEngagement(event.engagement_id) : undefined;
        if (!link) return;
        if (link.status !== "ended") {
          this.store.updateGliaLink(link.conversation_id, { status: "ended" });
          // Decision 2: the GVA has lost the chat, so the PAP conversation closes too.
          api.closeConversation(link.conversation_id);
        }
        this.wake(link.conversation_id);
        return;
      }
      case "engagement.request.failure": {
        const link = event.visitor_id ? this.store.gliaLinkByVisitor(event.visitor_id) : undefined;
        if (!link || link.status !== "queued") return;
        this.store.updateGliaLink(link.conversation_id, { status: "failed" });
        console.error(`[bridge] no one took ${link.conversation_id}: ${str(payload.engagement_request?.fail_reason) ?? "unknown reason"}`);
        this.say(api, link.conversation_id, NO_ONE_TEXT);
        api.closeConversation(link.conversation_id);
        this.wake(link.conversation_id);
        return;
      }
    }
  }

  // Internals

  private async inTurn(conversationId: string, requestId: string, work: (turn: Turn) => Promise<void>): Promise<void> {
    const turn: Turn = { requestId, lastReplyAt: null };
    this.turns.set(conversationId, turn);
    try {
      await work(turn);
    } finally {
      if (this.turns.get(conversationId) === turn) this.turns.delete(conversationId);
    }
  }

  /** Adds a message from the bridge itself, as the agent, answering the current turn. */
  private say(api: ConversationApi, conversationId: string, text: string): void {
    const turn = this.turns.get(conversationId);
    api.companyMessage(conversationId, { author: AGENT_AUTHOR, text, ...(turn ? { as_of_request: turn.requestId } : {}) });
  }

  /**
   * Returns the conversation's link once its engagement has started, creating the visitor and the
   * queue ticket on first use. Returns null when the conversation closed or the chat could not
   * start. The user has then been told why.
   */
  private async engaged(api: ConversationApi, conversationId: string, greeting: GliaLinkRow["greeting"]): Promise<GliaLinkRow | null> {
    if (!this.store.gliaLink(conversationId)) {
      let ticketId: string;
      try {
        const visitor = await this.client.createVisitor();
        this.store.createGliaLink({ conversation_id: conversationId, visitor_id: visitor.id, visitor_token: visitor.accessToken, visitor_secret: visitor.secret, greeting });
        ticketId = (await this.client.createQueueTicket(visitor.accessToken, this.webhook)).id;
        this.store.updateGliaLink(conversationId, { queue_ticket_id: ticketId });
      } catch (error) {
        console.error(`[bridge] could not start a Glia chat for ${conversationId}:`, errorText(error));
        // Forget the half-made link, so the next message tries again from the start.
        this.store.deleteGliaLink(conversationId);
        this.say(api, conversationId, UNREACHABLE_TEXT);
        return null;
      }
      if (api.get(conversationId)?.closed) {
        // The PAP side closed while the ticket was being made, so handleClose had no ticket to cancel.
        this.store.updateGliaLink(conversationId, { status: "ended" });
        await this.withVisitorToken(conversationId, (token) => this.client.cancelQueueTicket(token, ticketId)).catch((error) =>
          console.error(`[bridge] could not cancel the ticket for ${conversationId}:`, errorText(error)),
        );
        return null;
      }
    }
    const deadline = Date.now() + this.startTimeoutMs;
    for (;;) {
      const link = this.store.gliaLink(conversationId);
      const conversation = api.get(conversationId);
      if (!link || !conversation || conversation.closed) return null;
      if (link.status === "engaged") return link;
      // A failure webhook has already told the user and closed the conversation.
      if (link.status !== "queued") return null;
      if (Date.now() >= deadline) {
        console.error(`[bridge] no engagement.start for ${conversationId} after ${this.startTimeoutMs} ms`);
        this.say(api, conversationId, NO_START_TEXT);
        api.closeConversation(conversationId); // handleClose cancels the ticket.
        return null;
      }
      await this.waitForSignal(conversationId, deadline - Date.now());
    }
  }

  private async sendAndWait(api: ConversationApi, link: GliaLinkRow, turn: Turn, text: string): Promise<void> {
    const conversationId = link.conversation_id;
    try {
      // Decision 1. Production posted the greeting in the same second as a message sent right after
      // the start (2026-12-04), so the two could not be told apart. Waiting for the greeting first
      // settles the order.
      if (link.greeting === "drop" && !link.first_sent_at) await this.waitForGreeting(api, conversationId);
      const sentAt = await this.withVisitorToken(conversationId, (token, l) =>
        this.client.sendMessage(token, l.engagement_id!, gliaMessageId(conversationId, turn.requestId), text),
      );
      if (!this.store.gliaLink(conversationId)?.first_sent_at) {
        this.store.updateGliaLink(conversationId, { first_sent_at: sentAt ?? new Date().toISOString() });
      }
    } catch (error) {
      console.error(`[bridge] could not send a message for ${conversationId}:`, errorText(error));
      this.say(api, conversationId, UNREACHABLE_TEXT);
      return;
    }
    await this.waitForReplies(api, conversationId, turn);
  }

  /** Waits until the GVA's greeting has arrived, by webhook or transcript, or greetingTimeoutMs passes. */
  private async waitForGreeting(api: ConversationApi, conversationId: string): Promise<void> {
    const deadline = Date.now() + this.greetingTimeoutMs;
    for (;;) {
      await this.readTranscript(api, conversationId).catch((error) => console.error(`[bridge] transcript read failed for ${conversationId}:`, errorText(error)));
      if (this.greeted.has(conversationId)) {
        this.greeted.delete(conversationId);
        return;
      }
      if (api.get(conversationId)?.closed) return;
      const left = deadline - Date.now();
      if (left <= 0) {
        console.error(`[bridge] no greeting for ${conversationId} after ${this.greetingTimeoutMs} ms. Sending anyway`);
        return;
      }
      await this.waitForSignal(conversationId, Math.min(this.pollMs, left));
    }
  }

  /** Waits until the reply has been quiet for quietMs, or replyTimeoutMs passes with no reply. */
  private async waitForReplies(api: ConversationApi, conversationId: string, turn: Turn): Promise<void> {
    const started = Date.now();
    let lastPoll = Date.now();
    for (;;) {
      const conversation = api.get(conversationId);
      const link = this.store.gliaLink(conversationId);
      if (!conversation || conversation.closed || !link || link.status !== "engaged") return;
      const now = Date.now();
      const until = turn.lastReplyAt !== null ? turn.lastReplyAt + this.quietMs : started + this.replyTimeoutMs;
      if (now >= until) return;
      if (now - lastPoll >= this.pollMs) {
        lastPoll = now;
        await this.readTranscript(api, conversationId).catch((error) => console.error(`[bridge] transcript read failed for ${conversationId}:`, errorText(error)));
        continue;
      }
      await this.waitForSignal(conversationId, Math.min(this.pollMs - (now - lastPoll), until - now));
    }
  }

  private async readTranscript(api: ConversationApi, conversationId: string): Promise<void> {
    const link = this.store.gliaLink(conversationId);
    if (!link?.engagement_id) return;
    const messages = await this.withVisitorToken(conversationId, (token, l) => this.client.transcript(token, l.engagement_id!));
    for (const message of messages) this.deliver(api, conversationId, message);
  }

  /** Adds one Glia message to the PAP conversation, once, unless it is the visitor's own or the greeting. */
  private deliver(api: ConversationApi, conversationId: string, message: GliaChatMessage): void {
    if (!this.store.markGliaMessageSeen(conversationId, message.id)) return;
    if (message.senderType !== "operator") return; // The visitor's own messages, and system messages.
    const link = this.store.gliaLink(conversationId);
    if (!link) return;
    if (link.greeting === "drop" && isBefore(message.createdAt, link.first_sent_at)) {
      // Decision 1: the greeting. Tell a first send that waits for it.
      if (link.first_sent_at === null) this.greeted.add(conversationId);
      this.wake(conversationId);
      return;
    }
    const text = message.options.length > 0 ? `${message.content}\n\nOptions: ${message.options.join(", ")}` : message.content;
    if (!text.trim()) return;
    const operatorId = message.senderId ?? link.operator_id;
    const fromGva = operatorId === null || this.gva.has(operatorId);
    const turn = this.turns.get(conversationId);
    const input: CompanyMessageInput = { author: fromGva ? AGENT_AUTHOR : HUMAN_AUTHOR, text };
    if (turn && fromGva) input.as_of_request = turn.requestId;
    api.companyMessage(conversationId, input);
    if (turn) turn.lastReplyAt = Date.now();
    this.wake(conversationId);
  }

  /** Runs a visitor call. When Glia refuses the token, renews it once with the visitor secret. */
  private async withVisitorToken<T>(conversationId: string, call: (token: string, link: GliaLinkRow) => Promise<T>): Promise<T> {
    const link = this.store.gliaLink(conversationId);
    if (!link) throw new Error(`No Glia link for ${conversationId}`);
    try {
      return await call(link.visitor_token, link);
    } catch (error) {
      if (!(error instanceof GliaError && error.status === 401) || !link.visitor_secret) throw error;
      const token = await this.client.renewVisitorToken(link.visitor_id, link.visitor_secret);
      this.store.updateGliaLink(conversationId, { visitor_token: token });
      return call(token, { ...link, visitor_token: token });
    }
  }

  private wake(conversationId: string): void {
    this.signals.emit(conversationId);
  }

  private waitForSignal(conversationId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.signals.off(conversationId, done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.signals.once(conversationId, done);
    });
  }
}

/**
 * True when a GVA message came before the first visitor message, so it is the greeting. Before the
 * first send, every GVA message is. After it, Glia's own timestamps decide. A message in the same
 * second as the first send counts as a reply, because dropping a real answer is worse than passing
 * on a greeting.
 */
function isBefore(createdAt: string | null, firstSentAt: string | null): boolean {
  if (firstSentAt === null) return true;
  if (createdAt === null) return false;
  const a = Date.parse(createdAt);
  const b = Date.parse(firstSentAt);
  return Number.isFinite(a) && Number.isFinite(b) && a < b;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The bridge, wired to the real Glia from the service's settings. */
export function createGliaAgent(config: Config, store: Store, overrides: Partial<GliaAgentOptions> = {}): GliaAgent {
  if (!gliaConfigured(config)) throw new Error("The Glia bridge needs every GLIA_ setting and GLIA_WEBHOOK_SECRET. See .env.example.");
  const client = new GliaClient({
    apiBase: config.gliaApiBase,
    siteId: config.gliaSiteId,
    serviceKeyId: config.gliaServiceKeyId,
    serviceKeySecret: config.gliaServiceKeySecret,
    queueId: config.gliaQueueId,
    log: ({ method, path, status, ms }) =>
      store.trace({
        kind: "glia-out",
        method,
        path,
        status,
        client_id: null,
        user_tag: null,
        conversation_id: null,
        poppy_version: null,
        poppy_extensions: null,
        user_agent: null,
        detail: `${ms} ms`,
      }),
  });
  return new GliaAgent({
    store,
    client,
    webhookUrl: `${config.publicOrigin}/glia/webhooks`,
    webhookSecret: config.gliaWebhookSecret,
    gvaOperatorIds: config.gliaGvaOperatorIds,
    ...overrides,
  });
}
