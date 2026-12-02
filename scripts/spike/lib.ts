// Shared helpers for the M0 spike scripts: saved state, redaction, a log, and a small Phoenix
// channels client for Glia's sockets.
//
// Secrets: saved values live in data/spike/state.json (gitignored, mode 0600). Printed output and
// the log redact fields whose names look secret and strings that look like JWTs.

import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE_FILE = join(ROOT, "data", "spike", "state.json");
const LOG_FILE = join(ROOT, "data", "spike", "log.jsonl");
export const API_BASE = (process.env.GLIA_API_BASE ?? "https://api.glia.com").replace(/\/+$/, "");
export const SECRET_KEY = /token|secret|password|authorization|api_key|apikey|jwt|cookie|credential|ticket/i;
const JWT_LIKE = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;

export type State = Record<string, string>;

export function loadState(): State {
  if (!existsSync(STATE_FILE)) return {};
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

export function saveState(state: State): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(STATE_FILE, 0o600);
}

/** Fills in ${ENV_NAME}, ${state:name} and ${uuid}. Fails loudly on a missing value. */
export function fill(text: string, state: State, env: NodeJS.ProcessEnv = process.env): string {
  return text.replace(/\$\{(state:)?([A-Za-z0-9_.-]+)\}/g, (_match, fromState: string | undefined, name: string) => {
    if (!fromState && name === "uuid") return randomUUID();
    const value = fromState ? state[name] : env[name];
    if (value === undefined || value === "") throw new Error(`No value for ${fromState ? `state:${name}` : `$${name}`}`);
    return value;
  });
}

/** Copies a JSON value with secret-looking fields and JWT-looking strings replaced. */
export function redact(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if (SECRET_KEY.test(key) || JWT_LIKE.test(value)) return `[redacted, ${value.length} chars]`;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

export function redactUrl(url: URL): string {
  const copy = new URL(url);
  for (const k of [...copy.searchParams.keys()]) if (SECRET_KEY.test(k)) copy.searchParams.set(k, "[redacted]");
  return copy.toString();
}

/** Reads a field by dot path. Numeric parts index arrays. */
export function pick(value: unknown, path: string): unknown {
  let current: any = value;
  for (const part of path.split(".")) {
    if (current == null) return undefined;
    current = current[/^\d+$/.test(part) ? Number(part) : part];
  }
  return current;
}

export function log(entry: Record<string, unknown>): void {
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  appendFileSync(LOG_FILE, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

export function print(label: string, value?: unknown): void {
  if (value === undefined) console.log(label);
  else console.log(`${label}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
}

export interface HttpResult {
  status: number;
  body: any;
  headers: Record<string, string>;
}

/** One HTTP call to Glia. Logs it redacted. Never throws on a status, only on a network error. */
export async function glia(method: string, pathOrUrl: string, options: { token?: string; body?: unknown; headers?: Record<string, string>; quiet?: boolean } = {}): Promise<HttpResult> {
  const url = new URL(pathOrUrl.startsWith("http") ? pathOrUrl : `${API_BASE}${pathOrUrl}`);
  // Browsers send "*/*", and Glia's reference client relies on that for most calls.
  const headers: Record<string, string> = { accept: "*/*", ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    headers["content-type"] ??= "application/json";
  }
  const started = Date.now();
  const response = await fetch(url, { method, headers, body, redirect: "manual" });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  const responseHeaders = Object.fromEntries(response.headers.entries());
  log({
    kind: "http",
    method,
    url: redactUrl(url),
    request_body: body === undefined ? null : redact(safeJson(body)),
    status: response.status,
    ms: Date.now() - started,
    response_body: redact(parsed),
  });
  if (!options.quiet) console.log(`  ${method} ${url.pathname} -> ${response.status} in ${Date.now() - started} ms`);
  return { status: response.status, body: parsed, headers: responseHeaders };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface PhoenixMessage {
  joinRef: string | null;
  ref: string | null;
  topic: string;
  event: string;
  payload: any;
}

/**
 * A minimal Phoenix channels client, serializer version 2.0.0 (array frames).
 * Glia's state socket and its web chat socket both accept this version.
 * It never reconnects on its own: each Glia socket ticket works for one connect only.
 */
export class PhoenixSocket {
  readonly label: string;
  private ws: WebSocket;
  private ref = 0;
  private replies = new Map<string, (message: PhoenixMessage) => void>();
  private listeners: ((message: PhoenixMessage) => void)[] = [];
  private heartbeat: NodeJS.Timeout | undefined;
  closed: Promise<{ code: number; reason: string }>;

  private constructor(label: string, ws: WebSocket) {
    this.label = label;
    this.ws = ws;
    this.closed = new Promise((resolve) => {
      ws.addEventListener("close", (event) => {
        if (this.heartbeat) clearInterval(this.heartbeat);
        log({ kind: "socket", socket: label, dir: "close", code: event.code, reason: event.reason });
        resolve({ code: event.code, reason: event.reason });
      });
    });
    ws.addEventListener("message", (event) => this.receive(String(event.data)));
  }

  /** Opens `<websocketUrl>/websocket?<params>&vsn=2.0.0`, as Phoenix client libraries do. */
  static open(label: string, websocketUrl: string, params: Record<string, string>): Promise<PhoenixSocket> {
    const url = new URL(websocketUrl.replace(/\/+$/, "").endsWith("/websocket") ? websocketUrl : `${websocketUrl.replace(/\/+$/, "")}/websocket`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("vsn", "2.0.0");
    log({ kind: "socket", socket: label, dir: "open", url: redactUrl(url) });
    const ws = new WebSocket(url);
    const socket = new PhoenixSocket(label, ws);
    return new Promise((resolve, reject) => {
      ws.addEventListener("open", () => {
        socket.heartbeat = setInterval(() => socket.send(null, "phoenix", "heartbeat", {}), 25_000);
        resolve(socket);
      });
      ws.addEventListener("error", () => reject(new Error(`${label} socket failed to open. A spent or expired ticket gets a 403 with no reason.`)));
    });
  }

  on(listener: (message: PhoenixMessage) => void): void {
    this.listeners.push(listener);
  }

  /** Joins a topic and resolves with the reply payload: {status, response}. */
  async join(topic: string, payload: unknown, timeoutMs = 10_000): Promise<{ status: string; response: any; joinRef: string }> {
    const joinRef = String(++this.ref);
    const reply = await this.request(joinRef, joinRef, topic, "phx_join", payload, timeoutMs);
    return { status: reply.payload?.status, response: reply.payload?.response, joinRef };
  }

  leave(topic: string, joinRef: string): void {
    this.send(joinRef, topic, "phx_leave", {});
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws.close();
  }

  private request(joinRef: string | null, ref: string, topic: string, event: string, payload: unknown, timeoutMs: number): Promise<PhoenixMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.replies.delete(ref);
        reject(new Error(`${this.label}: no reply to ${event} on ${topic} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.replies.set(ref, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.frame(joinRef, ref, topic, event, payload);
    });
  }

  private send(joinRef: string | null, topic: string, event: string, payload: unknown): void {
    this.frame(joinRef, String(++this.ref), topic, event, payload);
  }

  private frame(joinRef: string | null, ref: string, topic: string, event: string, payload: unknown): void {
    if (event !== "heartbeat") log({ kind: "socket", socket: this.label, dir: "out", topic, event, payload: redact(payload) });
    this.ws.send(JSON.stringify([joinRef, ref, topic, event, payload]));
  }

  private receive(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      log({ kind: "socket", socket: this.label, dir: "in", raw: text.slice(0, 500) });
      return;
    }
    if (!Array.isArray(frame) || frame.length !== 5) {
      log({ kind: "socket", socket: this.label, dir: "in", unexpected: redact(frame) });
      return;
    }
    const [joinRef, ref, topic, event, payload] = frame as [string | null, string | null, string, string, any];
    const message: PhoenixMessage = { joinRef, ref, topic, event, payload };
    if (topic === "phoenix" && event === "phx_reply") return;
    log({ kind: "socket", socket: this.label, dir: "in", topic, event, payload: redact(payload) });
    if (event === "phx_reply" && ref && this.replies.has(ref)) {
      const resolve = this.replies.get(ref)!;
      this.replies.delete(ref);
      resolve(message);
      return;
    }
    for (const listener of this.listeners) listener(message);
  }
}
