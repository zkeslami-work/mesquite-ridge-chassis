// SQLite store for Sessions, request IDs, conversations, events and the trace log.
// On Render's free plan the disk resets on each deploy or restart. That is accepted for the
// prototype: Muse starts new Sessions and conversations after a reset.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface SessionRow {
  client_id: string;
  sid: string;
  user_id: string;
  agent_id: string | null;
  account_id: string | null;
  ended_at: string | null;
}

export interface RequestRow {
  client_id: string;
  user_id: string;
  request_id: string;
  path: string;
  body_hash: string;
  status: number;
  response_json: string;
  conversation_id: string | null;
}

export interface ConversationRow {
  id: string;
  client_id: string;
  user_id: string;
  account_id: string | null;
  protocol_version: string;
  extensions_json: string;
  parent_id: string | null;
  user_requested_event_id: string | null;
  open_direct_id: string | null;
  pending: number;
  handoff: "none" | "pending";
  responder: "agent" | "human";
  closed: number;
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  seq: number;
  id: string;
  conversation_id: string;
  type: string;
  created_at: string;
  body_json: string;
}

/** One webhook event Glia sent about an engagement (the older engagement API). */
export interface GliaEventRow {
  seq: number;
  received_at: string;
  event_id: string;
  event_type: string;
  engagement_id: string | null;
  visitor_id: string | null;
  payload_json: string;
}

/**
 * The bridge's link from a PAP conversation to its Glia visitor and engagement. The visitor token
 * and secret reach only that one visitor. They live here so the token can be renewed.
 */
export interface GliaLinkRow {
  conversation_id: string;
  visitor_id: string;
  visitor_token: string;
  visitor_secret: string;
  queue_ticket_id: string | null;
  engagement_id: string | null;
  operator_id: string | null;
  /** queued, engaged, ended or failed. */
  status: "queued" | "engaged" | "ended" | "failed";
  /** "drop" when the conversation started with a message, "forward" for a Direct Conversation. */
  greeting: "drop" | "forward";
  /** Glia's timestamp of the first visitor message. GVA messages before it are the greeting. */
  first_sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TraceRow {
  seq: number;
  ts: string;
  kind: string;
  method: string;
  path: string;
  status: number | null;
  client_id: string | null;
  user_tag: string | null;
  conversation_id: string | null;
  poppy_version: string | null;
  poppy_extensions: string | null;
  user_agent: string | null;
  detail: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  client_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT,
  account_id TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, sid)
);
CREATE TABLE IF NOT EXISTS requests (
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  path TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  conversation_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, user_id, request_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  account_id TEXT,
  protocol_version TEXT NOT NULL,
  extensions_json TEXT NOT NULL,
  parent_id TEXT,
  user_requested_event_id TEXT,
  open_direct_id TEXT,
  pending INTEGER NOT NULL DEFAULT 0,
  handoff TEXT NOT NULL DEFAULT 'none',
  responder TEXT NOT NULL DEFAULT 'agent',
  closed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_conversation ON events (conversation_id, seq);
CREATE TABLE IF NOT EXISTS glia_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  engagement_id TEXT,
  visitor_id TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS glia_events_by_engagement ON glia_events (engagement_id, seq);
CREATE INDEX IF NOT EXISTS glia_events_by_visitor ON glia_events (visitor_id, seq);
CREATE TABLE IF NOT EXISTS glia_links (
  conversation_id TEXT PRIMARY KEY,
  visitor_id TEXT NOT NULL UNIQUE,
  visitor_token TEXT NOT NULL,
  visitor_secret TEXT NOT NULL,
  queue_ticket_id TEXT,
  engagement_id TEXT UNIQUE,
  operator_id TEXT,
  status TEXT NOT NULL,
  greeting TEXT NOT NULL,
  first_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS glia_seen_messages (
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (conversation_id, message_id)
);
CREATE TABLE IF NOT EXISTS trace (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER,
  client_id TEXT,
  user_tag TEXT,
  conversation_id TEXT,
  poppy_version TEXT,
  poppy_extensions TEXT,
  user_agent TEXT,
  detail TEXT
);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  now(): string {
    return new Date().toISOString();
  }

  // Sessions

  getSession(clientId: string, sid: string): SessionRow | undefined {
    return this.db
      .prepare("SELECT client_id, sid, user_id, agent_id, account_id, ended_at FROM sessions WHERE client_id = ? AND sid = ?")
      .get(clientId, sid) as SessionRow | undefined;
  }

  createSession(clientId: string, sid: string, userId: string, agentId: string | null): SessionRow {
    this.db
      .prepare("INSERT INTO sessions (client_id, sid, user_id, agent_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(clientId, sid, userId, agentId, this.now());
    return { client_id: clientId, sid, user_id: userId, agent_id: agentId, account_id: null, ended_at: null };
  }

  // Request IDs (spec 8.3). Unique per client_id and User ID.

  getRequest(clientId: string, userId: string, requestId: string): RequestRow | undefined {
    return this.db
      .prepare(
        "SELECT client_id, user_id, request_id, path, body_hash, status, response_json, conversation_id FROM requests WHERE client_id = ? AND user_id = ? AND request_id = ?",
      )
      .get(clientId, userId, requestId) as RequestRow | undefined;
  }

  saveRequest(row: RequestRow): void {
    this.db
      .prepare(
        "INSERT INTO requests (client_id, user_id, request_id, path, body_hash, status, response_json, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.client_id, row.user_id, row.request_id, row.path, row.body_hash, row.status, row.response_json, row.conversation_id, this.now());
  }

  // Conversations

  createConversation(row: Omit<ConversationRow, "pending" | "handoff" | "responder" | "closed" | "created_at" | "updated_at" | "open_direct_id">): ConversationRow {
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO conversations (id, client_id, user_id, account_id, protocol_version, extensions_json, parent_id, user_requested_event_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.client_id, row.user_id, row.account_id, row.protocol_version, row.extensions_json, row.parent_id, row.user_requested_event_id, now, now);
    return this.getConversation(row.id)!;
  }

  getConversation(id: string): ConversationRow | undefined {
    return this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  }

  updateConversation(id: string, fields: Partial<Pick<ConversationRow, "account_id" | "open_direct_id" | "pending" | "handoff" | "responder" | "closed">>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => fields[k] as string | number | null);
    this.db.prepare(`UPDATE conversations SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, this.now(), id);
  }

  listConversations(limit = 50): ConversationRow[] {
    return this.db.prepare("SELECT * FROM conversations ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as ConversationRow[];
  }

  // Events (spec 8.5). The event ID doubles as the cursor.

  appendEvent(conversationId: string, id: string, type: string, body: Record<string, unknown>): EventRow {
    const createdAt = this.now();
    const result = this.db
      .prepare("INSERT INTO events (id, conversation_id, type, created_at, body_json) VALUES (?, ?, ?, ?, ?)")
      .run(id, conversationId, type, createdAt, JSON.stringify(body));
    return { seq: Number(result.lastInsertRowid), id, conversation_id: conversationId, type, created_at: createdAt, body_json: JSON.stringify(body) };
  }

  getEvent(id: string): EventRow | undefined {
    return this.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow | undefined;
  }

  eventsAfter(conversationId: string, afterSeq: number, limit: number): EventRow[] {
    return this.db
      .prepare("SELECT * FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(conversationId, afterSeq, limit) as unknown as EventRow[];
  }

  // Trace log for the console and spike S1. Never stores Session JWTs or tokens.

  trace(row: Omit<TraceRow, "seq" | "ts">): void {
    this.db
      .prepare(
        "INSERT INTO trace (ts, kind, method, path, status, client_id, user_tag, conversation_id, poppy_version, poppy_extensions, user_agent, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(this.now(), row.kind, row.method, row.path, row.status, row.client_id, row.user_tag, row.conversation_id, row.poppy_version, row.poppy_extensions, row.user_agent, row.detail);
  }

  recentTrace(limit = 200): TraceRow[] {
    return this.db.prepare("SELECT * FROM trace ORDER BY seq DESC LIMIT ?").all(limit) as unknown as TraceRow[];
  }

  /** Stores a Glia webhook event once. Returns false when Glia sent the same event_id again. */
  addGliaEvent(row: Omit<GliaEventRow, "seq" | "received_at">): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO glia_events (received_at, event_id, event_type, engagement_id, visitor_id, payload_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.now(), row.event_id, row.event_type, row.engagement_id, row.visitor_id, row.payload_json);
    return Number(result.changes) > 0;
  }

  /**
   * Glia events after `afterSeq`, oldest first. With a visitor id, also returns events for every
   * engagement that visitor started, because chat message events carry no visitor id.
   */
  gliaEvents(filter: { visitorId?: string; engagementId?: string; afterSeq?: number; limit?: number }): GliaEventRow[] {
    const after = filter.afterSeq ?? 0;
    const limit = filter.limit ?? 200;
    if (filter.engagementId) {
      return this.db
        .prepare("SELECT * FROM glia_events WHERE engagement_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(filter.engagementId, after, limit) as unknown as GliaEventRow[];
    }
    if (filter.visitorId) {
      return this.db
        .prepare(
          "SELECT * FROM glia_events WHERE seq > ? AND (visitor_id = ? OR engagement_id IN (SELECT engagement_id FROM glia_events WHERE visitor_id = ? AND engagement_id IS NOT NULL)) ORDER BY seq LIMIT ?",
        )
        .all(after, filter.visitorId, filter.visitorId, limit) as unknown as GliaEventRow[];
    }
    return this.db.prepare("SELECT * FROM glia_events WHERE seq > ? ORDER BY seq DESC LIMIT ?").all(after, limit) as unknown as GliaEventRow[];
  }

  // Glia links (the bridge, M2)

  createGliaLink(row: Pick<GliaLinkRow, "conversation_id" | "visitor_id" | "visitor_token" | "visitor_secret" | "greeting">): GliaLinkRow {
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO glia_links (conversation_id, visitor_id, visitor_token, visitor_secret, status, greeting, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(row.conversation_id, row.visitor_id, row.visitor_token, row.visitor_secret, row.greeting, now, now);
    return this.gliaLink(row.conversation_id)!;
  }

  gliaLink(conversationId: string): GliaLinkRow | undefined {
    return this.db.prepare("SELECT * FROM glia_links WHERE conversation_id = ?").get(conversationId) as GliaLinkRow | undefined;
  }

  gliaLinkByVisitor(visitorId: string): GliaLinkRow | undefined {
    return this.db.prepare("SELECT * FROM glia_links WHERE visitor_id = ?").get(visitorId) as GliaLinkRow | undefined;
  }

  gliaLinkByEngagement(engagementId: string): GliaLinkRow | undefined {
    return this.db.prepare("SELECT * FROM glia_links WHERE engagement_id = ?").get(engagementId) as GliaLinkRow | undefined;
  }

  updateGliaLink(conversationId: string, fields: Partial<Pick<GliaLinkRow, "visitor_token" | "queue_ticket_id" | "engagement_id" | "operator_id" | "status" | "first_sent_at">>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => fields[k] as string | null);
    this.db.prepare(`UPDATE glia_links SET ${sets}, updated_at = ? WHERE conversation_id = ?`).run(...values, this.now(), conversationId);
  }

  deleteGliaLink(conversationId: string): void {
    this.db.prepare("DELETE FROM glia_links WHERE conversation_id = ?").run(conversationId);
  }

  /** Records a Glia message id for a conversation. False when it was already recorded. */
  markGliaMessageSeen(conversationId: string, messageId: string): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO glia_seen_messages (conversation_id, message_id) VALUES (?, ?)").run(conversationId, messageId);
    return Number(result.changes) > 0;
  }
}
