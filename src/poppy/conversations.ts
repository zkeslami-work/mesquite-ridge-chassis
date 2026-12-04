// The Poppy conversation endpoint (spec section 8). This is the "adapter" pattern from the kit's
// patterns/conversations.md: this module owns the event log, cursors, request ID dedup and the state
// fields. A CompanyAgent behind it does the talking: the echo agent in M1, the Glia bridge from M2.

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Config } from "../config.ts";
import { canonicalJson, HttpError } from "../http.ts";
import type { ConversationRow, EventRow, Store } from "../store.ts";
import type { VerifiedSession } from "./session.ts";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const PAGE_SIZE = 100;

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

export interface PaMessage {
  author: { type: string };
  text?: string;
  data?: Record<string, unknown>;
  context?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  as_of_cursor?: string;
}

export interface CompanyMessageInput {
  text?: string;
  data?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  author?: { type: "agent" | "human"; id?: string; name?: string; image?: string };
  as_of_request?: string;
}

/** What a CompanyAgent may do to a conversation. */
export interface ConversationApi {
  companyMessage(conversationId: string, message: CompanyMessageInput): string;
  setState(conversationId: string, fields: { handoff?: "none" | "pending"; responder?: "agent" | "human"; closed?: boolean }): void;
  authorization(conversationId: string, scope: string): void;
  get(conversationId: string): ConversationRow | undefined;
  eventsSince(conversationId: string, afterSeq: number): EventRow[];
  /** Closes the conversation as if the Personal Agent had, including its Direct Conversation. */
  closeConversation(conversationId: string): void;
}

/** The agent behind the endpoint. Each handler runs in the order requests were accepted (8.3). */
export interface CompanyAgent {
  readonly description: string;
  handleMessage(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; message: PaMessage; session: VerifiedSession }): Promise<void>;
  handleHandoff(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; session: VerifiedSession }): Promise<void>;
  handleHandoffCancel(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; session: VerifiedSession }): Promise<void>;
  /** A Direct Conversation opened without a message, so the Company speaks first (8.10). */
  handleDirectOpen(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; session: VerifiedSession }): Promise<void>;
  handleClose(api: ConversationApi, conversation: ConversationRow): Promise<void>;
}

type Accepted = { status: number; conversationId: string };

function badRequest(description: string): HttpError {
  return new HttpError(400, { error: "invalid_request", error_description: description });
}

function notFound(): HttpError {
  return new HttpError(404, { error: "conversation_not_found" });
}

function validateMessage(value: unknown): PaMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("message must be an object");
  const m = { ...(value as Record<string, unknown>) };
  delete m.id; // The Personal Agent doesn't send id or role, and the Company ignores them (8.4).
  delete m.role;
  const author = m.author as Record<string, unknown> | undefined;
  if (!author || typeof author !== "object" || typeof author.type !== "string") throw badRequest("message.author.type is required");
  if (m.text !== undefined && typeof m.text !== "string") throw badRequest("message.text must be a string");
  for (const field of ["data", "context", "extensions"]) {
    const v = m[field];
    if (v !== undefined && (v === null || typeof v !== "object" || Array.isArray(v))) throw badRequest(`message.${field} must be an object`);
  }
  if (m.text === undefined && m.data === undefined && m.context === undefined && m.extensions === undefined) {
    throw badRequest("A message needs at least one of text, data, context or extensions");
  }
  if (m.as_of_cursor !== undefined && (typeof m.as_of_cursor !== "string" || !ID_PATTERN.test(m.as_of_cursor))) {
    throw badRequest("message.as_of_cursor is malformed");
  }
  return m as unknown as PaMessage;
}

function requestBody(value: unknown): Record<string, unknown> & { id: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("Body must be a JSON object");
  const body = value as Record<string, unknown>;
  if (typeof body.id !== "string" || !ID_PATTERN.test(body.id)) throw badRequest("Body needs a request id of 1 to 256 URL-safe base64 characters");
  return body as Record<string, unknown> & { id: string };
}

export function parseWait(value: string | null, maxWait: number): number {
  if (value === null) return 0;
  if (!/^\d+$/.test(value)) throw badRequest("wait must be a whole number of seconds");
  return Math.min(Number(value), maxWait);
}

export function eventToJson(row: EventRow): Record<string, unknown> {
  return { id: row.id, type: row.type, created_at: row.created_at, ...JSON.parse(row.body_json) };
}

export class ConversationService implements ConversationApi {
  readonly endpoint: string;
  private readonly config: Config;
  private readonly store: Store;
  private agent: CompanyAgent;
  private readonly notifier = new EventEmitter();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(config: Config, store: Store, agent: CompanyAgent) {
    this.config = config;
    this.store = store;
    this.agent = agent;
    this.endpoint = `${config.publicOrigin}/poppy/conversations`;
    this.notifier.setMaxListeners(1000);
  }

  setAgent(agent: CompanyAgent): void {
    this.agent = agent;
  }

  get agentDescription(): string {
    return this.agent.description;
  }

  // ConversationApi, used by agents.

  get(conversationId: string): ConversationRow | undefined {
    return this.store.getConversation(conversationId);
  }

  eventsSince(conversationId: string, afterSeq: number): EventRow[] {
    return this.store.eventsAfter(conversationId, afterSeq, 10_000);
  }

  companyMessage(conversationId: string, input: CompanyMessageInput): string {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation || conversation.closed) return "";
    const declared = JSON.parse(conversation.extensions_json) as Record<string, string>;
    const message: Record<string, unknown> = {
      id: newId("msg"),
      role: "company",
      author: input.author ?? { type: "agent" },
    };
    if (input.as_of_request && (input.author?.type ?? "agent") === "agent") message.as_of_request = input.as_of_request;
    if (input.text !== undefined) message.text = input.text;
    if (input.data !== undefined) message.data = input.data;
    if (input.extensions) {
      // Send extension content only when the conversation's requests declared that extension (8.4).
      const allowed = Object.fromEntries(Object.entries(input.extensions).filter(([name]) => name in declared));
      if (Object.keys(allowed).length > 0) message.extensions = allowed;
    }
    this.store.appendEvent(conversationId, newId("evt"), "message", { message });
    this.notify(conversationId);
    return message.id as string;
  }

  setState(conversationId: string, fields: { handoff?: "none" | "pending"; responder?: "agent" | "human"; closed?: boolean }): void {
    const before = this.store.getConversation(conversationId);
    if (!before) return;
    const next = {
      handoff: fields.handoff ?? before.handoff,
      responder: fields.responder ?? before.responder,
      closed: fields.closed === undefined ? before.closed : fields.closed ? 1 : 0,
    };
    if (next.closed) next.handoff = "none";
    if (next.handoff === before.handoff && next.responder === before.responder && next.closed === before.closed) return;
    this.store.updateConversation(conversationId, { ...next, ...(next.closed ? { pending: 0 } : {}) });
    this.store.appendEvent(conversationId, newId("evt"), "state", {
      handoff: next.handoff,
      responder: next.responder,
      closed: next.closed === 1,
    });
    this.notify(conversationId);
  }

  authorization(conversationId: string, scope: string): void {
    this.store.appendEvent(conversationId, newId("evt"), "authorization", { error: "insufficient_scope", scope });
    this.notify(conversationId);
  }

  // Internals

  private notify(conversationId: string): void {
    this.notifier.emit(conversationId);
  }

  private bodyHash(body: unknown): string {
    return createHash("sha256").update(canonicalJson(body)).digest("base64url");
  }

  /** Ownership per spec 8.2. accountId is the signed-in account, or null when signed out. */
  private owned(conversationId: string, session: VerifiedSession, accountId: string | null): ConversationRow {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation || conversation.client_id !== session.clientId || conversation.user_id !== session.userId) throw notFound();
    if (conversation.account_id) {
      if (!accountId) {
        throw new HttpError(401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${this.config.publicOrigin}/.well-known/oauth-protected-resource"` });
      }
      if (accountId !== conversation.account_id) throw notFound();
    } else if (accountId) {
      this.store.updateConversation(conversation.id, { account_id: accountId });
      return this.store.getConversation(conversation.id)!;
    }
    return conversation;
  }

  /** Runs a turn after the ones accepted before it, so requests act in accepted order (8.3). */
  private enqueue(conversationId: string, work: (conversation: ConversationRow) => Promise<void>): void {
    const conversation = this.store.getConversation(conversationId)!;
    this.store.updateConversation(conversationId, { pending: conversation.pending + 1 });
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const current = this.store.getConversation(conversationId);
        if (!current || current.closed) return; // A close may drop requests not yet acted on (8.12).
        await work(current);
      })
      .catch((error) => {
        console.error(`[conversations] turn failed in ${conversationId}:`, error);
        this.companyMessage(conversationId, { text: "Sorry, something went wrong on our side. Please try again." });
      })
      .finally(() => {
        const current = this.store.getConversation(conversationId);
        if (current && !current.closed) this.store.updateConversation(conversationId, { pending: Math.max(0, current.pending - 1) });
        this.notify(conversationId);
      });
    this.queues.set(conversationId, next);
  }

  /** Returns the earlier response for a retried request ID, or throws request_id_conflict. */
  private replay(session: VerifiedSession, requestId: string, path: string, hash: string): Accepted | null {
    const earlier = this.store.getRequest(session.clientId, session.userId, requestId);
    if (!earlier) return null;
    if (earlier.path !== path || earlier.body_hash !== hash) throw new HttpError(409, { error: "request_id_conflict" });
    return { status: earlier.status, conversationId: earlier.conversation_id! };
  }

  private remember(session: VerifiedSession, requestId: string, path: string, hash: string, accepted: Accepted): Accepted {
    this.store.saveRequest({
      client_id: session.clientId,
      user_id: session.userId,
      request_id: requestId,
      path,
      body_hash: hash,
      status: accepted.status,
      response_json: JSON.stringify({ conversation_id: accepted.conversationId }),
      conversation_id: accepted.conversationId,
    });
    return accepted;
  }

  // Requests (8.2)

  /** POST {endpoint}: start a conversation, or a Direct Conversation (8.3, 8.10). */
  start(session: VerifiedSession, accountId: string | null, path: string, raw: unknown): Accepted {
    const body = requestBody(raw);
    const hash = this.bodyHash(body);
    const earlier = this.replay(session, body.id, path, hash);
    if (earlier) {
      this.owned(earlier.conversationId, session, accountId);
      return earlier;
    }

    const parentId = body.parent_conversation_id;
    const userRequestedEventId = body.user_requested_event_id;
    const hasMessage = body.message !== undefined;
    let message: PaMessage | null = null;
    if (hasMessage) message = validateMessage(body.message);

    let parent: ConversationRow | null = null;
    if (parentId !== undefined) {
      if (typeof parentId !== "string" || !ID_PATTERN.test(parentId)) throw badRequest("parent_conversation_id is malformed");
      parent = this.owned(parentId, session, accountId);
      if (parent.closed) throw new HttpError(409, { error: "conversation_closed" });
      if (parent.parent_id) throw badRequest("The parent is itself a Direct Conversation");
      if (parent.open_direct_id) throw new HttpError(409, { error: "direct_conversation_open", conversation_id: parent.open_direct_id });
      if (userRequestedEventId !== undefined) {
        const event = typeof userRequestedEventId === "string" ? this.store.getEvent(userRequestedEventId) : undefined;
        if (!event || event.conversation_id !== parent.id || event.type !== "user_requested") {
          throw badRequest("user_requested_event_id does not name a user_requested event in the parent");
        }
      }
    } else if (userRequestedEventId !== undefined) {
      throw badRequest("user_requested_event_id needs parent_conversation_id");
    }
    if (!message && !(parent && userRequestedEventId !== undefined)) throw badRequest("A new conversation starts with a message");

    const conversation = this.store.createConversation({
      id: newId("cnv"),
      client_id: session.clientId,
      user_id: session.userId,
      account_id: accountId,
      protocol_version: session.poppyVersion,
      extensions_json: JSON.stringify(session.extensions),
      parent_id: parent?.id ?? null,
      user_requested_event_id: (userRequestedEventId as string | undefined) ?? null,
    });
    if (parent) {
      this.store.updateConversation(parent.id, { open_direct_id: conversation.id });
      this.store.appendEvent(parent.id, newId("evt"), "direct_opened", { conversation_id: conversation.id });
      this.notify(parent.id);
    }
    const accepted = this.remember(session, body.id, path, hash, { status: 201, conversationId: conversation.id });

    if (message) {
      this.recordUserMessage(conversation.id, body.id, message);
      const m = message;
      this.enqueue(conversation.id, (c) => this.agent.handleMessage(this, c, { requestId: body.id, message: m, session }));
    } else {
      this.enqueue(conversation.id, (c) => this.agent.handleDirectOpen(this, c, { requestId: body.id, session }));
    }
    return accepted;
  }

  private recordUserMessage(conversationId: string, requestId: string, message: PaMessage): void {
    this.store.appendEvent(conversationId, newId("evt"), "message", { message: { ...message, id: requestId, role: "user" } });
    this.notify(conversationId);
  }

  private openForInput(conversationId: string, session: VerifiedSession, accountId: string | null): ConversationRow {
    const conversation = this.owned(conversationId, session, accountId);
    if (conversation.closed) throw new HttpError(409, { error: "conversation_closed" });
    if (conversation.open_direct_id) throw new HttpError(409, { error: "direct_conversation_open", conversation_id: conversation.open_direct_id });
    return conversation;
  }

  /** POST {endpoint}/{id}/messages (8.3). */
  message(session: VerifiedSession, accountId: string | null, conversationId: string, path: string, raw: unknown): Accepted {
    const body = requestBody(raw);
    const hash = this.bodyHash(body);
    const earlier = this.replay(session, body.id, path, hash);
    if (earlier) {
      this.owned(earlier.conversationId, session, accountId);
      return earlier;
    }
    const message = validateMessage(body.message);
    const conversation = this.openForInput(conversationId, session, accountId);
    const accepted = this.remember(session, body.id, path, hash, { status: 202, conversationId: conversation.id });
    this.recordUserMessage(conversation.id, body.id, message);
    this.enqueue(conversation.id, (c) => this.agent.handleMessage(this, c, { requestId: body.id, message, session }));
    return accepted;
  }

  /** POST {endpoint}/{id}/handoff and /handoff/cancel (8.9). */
  handoff(session: VerifiedSession, accountId: string | null, conversationId: string, path: string, raw: unknown, cancel: boolean): Accepted {
    const body = requestBody(raw);
    const hash = this.bodyHash(body);
    const earlier = this.replay(session, body.id, path, hash);
    if (earlier) {
      this.owned(earlier.conversationId, session, accountId);
      return earlier;
    }
    const conversation = this.openForInput(conversationId, session, accountId);
    const accepted = this.remember(session, body.id, path, hash, { status: 202, conversationId: conversation.id });
    this.enqueue(conversation.id, (c) =>
      cancel
        ? this.agent.handleHandoffCancel(this, c, { requestId: body.id, session })
        : this.agent.handleHandoff(this, c, { requestId: body.id, session }),
    );
    return accepted;
  }

  /** POST {endpoint}/{id}/close (8.12). A close doesn't wait its turn. */
  close(session: VerifiedSession, accountId: string | null, conversationId: string, path: string, raw: unknown): Accepted {
    const body = requestBody(raw);
    const hash = this.bodyHash(body);
    const earlier = this.replay(session, body.id, path, hash);
    if (earlier) {
      this.owned(earlier.conversationId, session, accountId);
      return earlier;
    }
    const conversation = this.owned(conversationId, session, accountId);
    const accepted = this.remember(session, body.id, path, hash, { status: 202, conversationId: conversation.id });
    if (!conversation.closed) this.closeConversation(conversation.id);
    return accepted;
  }

  /** Closes a conversation, its open Direct Conversation, and tells its parent. Agents may call it too. */
  closeConversation(conversationId: string): void {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation || conversation.closed) return;
    this.setState(conversationId, { closed: true, handoff: "none" });
    void this.agent.handleClose(this, conversation).catch((error) => console.error("[conversations] close hook failed:", error));
    if (conversation.open_direct_id) this.closeConversation(conversation.open_direct_id);
    if (conversation.parent_id) {
      const parent = this.store.getConversation(conversation.parent_id);
      if (parent && parent.open_direct_id === conversationId) {
        this.store.updateConversation(parent.id, { open_direct_id: null });
        this.store.appendEvent(parent.id, newId("evt"), "direct_closed", { conversation_id: conversationId });
        this.notify(parent.id);
      }
    }
  }

  /** GET {endpoint}/{id}/events, and the response of a POST with `wait` (8.3, 8.5). */
  async read(session: VerifiedSession, accountId: string | null, conversationId: string, cursor: string | null, wait: number): Promise<Record<string, unknown>> {
    const conversation = this.owned(conversationId, session, accountId);
    let afterSeq = 0;
    if (cursor !== null) {
      if (!ID_PATTERN.test(cursor)) throw new HttpError(400, { error: "invalid_cursor" });
      const event = this.store.getEvent(cursor);
      if (!event || event.conversation_id !== conversation.id) throw new HttpError(400, { error: "invalid_cursor" });
      afterSeq = event.seq;
    }

    const startedWorking = conversation.pending > 0;
    const deadline = Date.now() + wait * 1000;
    let rows = this.store.eventsAfter(conversation.id, afterSeq, PAGE_SIZE + 1);
    while (rows.length === 0 && Date.now() < deadline) {
      const current = this.store.getConversation(conversation.id)!;
      if (startedWorking && current.pending === 0) break; // working changed from true to false
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
        const onChange = () => done();
        function done() {
          clearTimeout(timer);
          notifier.off(conversation.id, onChange);
          resolve();
        }
        const notifier = this.notifier;
        notifier.on(conversation.id, onChange);
      });
      rows = this.store.eventsAfter(conversation.id, afterSeq, PAGE_SIZE + 1);
    }

    // A turn's last reply is appended just before the turn ends. Let pending callbacks run, then read
    // again, so a response that carries the final reply also reports `working: false`. Otherwise a
    // Personal Agent that reads until `working` is false would wait out a whole extra long poll.
    await new Promise((resolve) => setImmediate(resolve));
    rows = this.store.eventsAfter(conversation.id, afterSeq, PAGE_SIZE + 1);

    const hasMore = rows.length > PAGE_SIZE;
    const page = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
    const state = this.store.getConversation(conversation.id)!;
    return {
      conversation_id: conversation.id,
      events: page.map(eventToJson),
      cursor: page.length > 0 ? page[page.length - 1].id : cursor,
      has_more: hasMore,
      working: state.closed ? false : state.pending > 0,
      handoff: state.closed ? "none" : state.handoff,
      responder: state.responder,
      closed: state.closed === 1,
    };
  }
}
