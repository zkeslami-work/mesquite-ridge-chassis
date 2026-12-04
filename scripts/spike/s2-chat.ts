// Spike S2, also used for S4: one chat between a scripted visitor and a GVA, through Glia's
// public Interactions API and the web chat connector, run end to end.
//
// Every call and socket follows Glia's own docs and reference client, read on 2026-12-02:
//   salemove/interaction-coordinator  docs/external_api (guide, inbound, state socket, actions)
//   salemove/interaction-coordinator  priv/static/externals-api-v0.html (reference client)
//   salemove/web-chat-connector       docs/websocket-protocol.md and docs/http-api.md
// The entries endpoint has no docs yet. Its body comes from the reference client:
// {entry_type: "chat_message", content}.
//
// Usage:
//   npm run spike:s2 -- [--text "What are your branch hours?"]... [--queue <id>] [--listen 45]
//                       [--new-visitor] [--keep]
//   --text         a visitor message. Repeat it for more turns.
//   --queue        the GVA queue. Defaults to GLIA_GVA_QUEUE_ID.
//   --listen       seconds to wait for a reply to each message. Default 45.
//   --new-visitor  make a new visitor. Each visitor stays on the site for good, so the default
//                  reuses the one saved in data/spike/state.json.
//   --keep         do not leave the interaction at the end.
//
// Needs GLIA_SITE_ID, GLIA_SERVICE_KEY_ID and GLIA_SERVICE_KEY_SECRET in the environment. The key is
// a service credential API key (secret starts with glu_). Glia replaced site API keys with service
// credentials, and site keys stop working after 2026-12-31. The credential needs a policy that
// grants visitors:create on the site.
// Writes a redacted summary to data/spike/s2-<time>.json and every call to data/spike/log.jsonl.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_BASE, glia, loadState, PhoenixSocket, redact, ROOT, saveState } from "./lib.ts";

const VND = "application/vnd.salemove.v1+json";
const USER_AGENT = "mesquite-ridge-chassis-spike/0.1";
const CHAT_STATUSES = ["alerting", "connecting", "connected"];

interface Args {
  texts: string[];
  queue: string;
  listenSeconds: number;
  newVisitor: boolean;
  keep: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { texts: [], queue: process.env.GLIA_GVA_QUEUE_ID ?? "", listenSeconds: 45, newVisitor: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--text") args.texts.push(argv[++i] ?? "");
    else if (arg === "--queue") args.queue = argv[++i] ?? "";
    else if (arg === "--listen") args.listenSeconds = Number(argv[++i]);
    else if (arg === "--new-visitor") args.newVisitor = true;
    else if (arg === "--keep") args.keep = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (args.texts.length === 0) args.texts.push("What are your branch hours?");
  return args;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Stop(`Set ${name} in .env first.`);
  return value;
}

class Stop extends Error {}

interface Check {
  id: string;
  question: string;
  result: "pass" | "fail" | "info";
  detail: string;
}

const summary = {
  started_at: new Date().toISOString(),
  api_base: API_BASE,
  visitor_id: null as string | null,
  interaction_id: null as string | null,
  checks: [] as Check[],
  state_changes: [] as unknown[],
  entries: [] as unknown[],
  typing: [] as unknown[],
  outcomes: [] as unknown[],
};

function check(id: string, question: string, result: Check["result"], detail: string): void {
  summary.checks.push({ id, question, result, detail });
  console.log(`${result.toUpperCase().padEnd(4)} ${id} ${question}${detail ? `: ${detail}` : ""}`);
}

function must(ok: boolean, id: string, question: string, detail: string): void {
  check(id, question, ok ? "pass" : "fail", detail);
  if (!ok) throw new Stop(`${id} failed. Stopping here, as the plan asks.`);
}

const ok2xx = (status: number) => status >= 200 && status < 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- interaction state --------------------------------------------------------------------

let latestState: Record<string, any> = {};
let lastView = "";
const stateListeners = new Set<() => void>();

function interaction(id: string): any {
  return latestState[id];
}

/** The visitor's chat connection in this interaction, as the reference client finds it. */
function findChat(interactionId: string): { roomId: string; status: string } | null {
  const inter = interaction(interactionId);
  const own = inter?.participants?.[inter.own_participant_id];
  for (const mc of own?.media_connections ?? []) {
    if (mc?.channel === "digital" && mc?.medium === "chat" && CHAT_STATUSES.includes(mc.status) && mc.room?.id) {
      return { roomId: mc.room.id, status: mc.status };
    }
  }
  return null;
}

/** A short view of one interaction, printed when it changes. */
function view(interactionId: string): Record<string, unknown> | null {
  const inter = interaction(interactionId);
  if (!inter) return null;
  const own = inter.participants?.[inter.own_participant_id];
  return {
    stopped_at: inter.stopped_at ?? null,
    own_status: own?.status ?? null,
    own_last_cause: own?.last_cause?.root?.action ?? null,
    chat: findChat(interactionId),
    participants: Object.values<any>(inter.participants ?? {}).map((p) => ({
      kind: p.kind,
      status: p.status,
      id: p.user?.id ?? p.queue?.id ?? p.external?.id ?? null,
    })),
  };
}

function onState(payload: unknown, interactionId: () => string | null): void {
  latestState = (payload as Record<string, any>) ?? {};
  const id = interactionId();
  if (id) {
    const v = view(id);
    const text = JSON.stringify(v);
    if (text !== lastView) {
      lastView = text;
      summary.state_changes.push({ at: new Date().toISOString(), ...v });
      console.log(`     state ${text}`);
    }
  }
  for (const listener of stateListeners) listener();
}

function waitFor<T>(predicate: () => T | null | undefined, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const done = (value: T | null) => {
      clearTimeout(timer);
      clearInterval(poll);
      stateListeners.delete(test);
      resolve(value);
    };
    const test = () => {
      const value = predicate();
      if (value) done(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const poll = setInterval(test, 500);
    stateListeners.add(test);
    test();
  });
}

// --- chat entries ---------------------------------------------------------------------------

interface Seen {
  id: string;
  type: string;
  senderKind: string;
  participantKind: string;
  content: string;
  at: number;
  via: string;
}

const seen = new Map<string, Seen>();
let duplicates = 0;

/** Bots and operators both arrive as sender.kind "user". The state tells them apart. */
function participantKind(interactionId: string, entry: any): string {
  if (entry?.sender?.kind !== "user") return entry?.sender?.kind ?? "unknown";
  const userId = entry?.sender?.user?.id;
  const match = Object.values<any>(interaction(interactionId)?.participants ?? {}).find((p) => p.user?.id === userId);
  return match?.kind ?? "user (not in state)";
}

function addEntry(interactionId: string, entry: any, via: string): void {
  if (!entry?.id) return;
  if (seen.has(entry.id)) {
    duplicates++;
    return;
  }
  const item: Seen = {
    id: entry.id,
    type: entry.type,
    senderKind: entry.sender?.kind ?? "unknown",
    participantKind: participantKind(interactionId, entry),
    content: String(entry.payload?.content ?? ""),
    at: Date.now(),
    via,
  };
  seen.set(entry.id, item);
  summary.entries.push(redact({ ...item, created_at: entry.created_at, sender: entry.sender }));
  console.log(`     entry ${item.type} from ${item.senderKind}/${item.participantKind} (${via}): ${item.content.slice(0, 160)}`);
}

async function joinRoom(socket: PhoenixSocket, roomId: string): Promise<{ status: string; joinRef: string; reason: string }> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const reply = await socket.join(`room:${roomId}`, {});
    if (reply.status === "ok") return { status: "ok", joinRef: reply.joinRef, reason: "" };
    const reason = reply.response?.reason ?? JSON.stringify(reply.response);
    console.log(`     room join ${reply.status} (${reason}), attempt ${attempt}`);
    if (reason !== "unauthorized" && reason !== "internal_error") return { status: reply.status, joinRef: reply.joinRef, reason };
    await sleep(2000);
  }
  return { status: "error", joinRef: "", reason: "unauthorized after 6 attempts" };
}

async function wccTicket(token: string): Promise<{ ticket: string; websocketUrl: string }> {
  const r = await glia("POST", "/api/v2/connections/web-chats/auth-tickets", { token, headers: { accept: VND }, body: {} });
  must(ok2xx(r.status) && !!r.body?.ticket && !!r.body?.websocket_url, "S2.7", "Web chat socket ticket", `HTTP ${r.status}`);
  return { ticket: r.body.ticket, websocketUrl: r.body.websocket_url };
}

// --- the run --------------------------------------------------------------------------------

async function run(args: Args): Promise<void> {
  const siteId = env("GLIA_SITE_ID");
  if (!args.queue) throw new Stop("Set GLIA_GVA_QUEUE_ID in .env or pass --queue.");
  const state = loadState();

  console.log("1. Service credential token");
  // A service credential authenticates like a user API key. Its token is account-level, valid 1 hour.
  const service = await glia("POST", "/operator_authentication/tokens", {
    headers: { accept: VND },
    body: { api_key_id: env("GLIA_SERVICE_KEY_ID"), api_key_secret: env("GLIA_SERVICE_KEY_SECRET") },
  });
  must(ok2xx(service.status) && !!service.body?.token, "S2.1", "A service credential key gives a bearer token", `HTTP ${service.status}`);
  const serviceToken: string = service.body.token;

  async function newVisitor(): Promise<void> {
    // With a user or service token, site_id in the body picks the site. Needs visitors:create.
    const v = await glia("POST", "/visitors", { token: serviceToken, headers: { accept: VND }, body: { site_id: siteId, visitor_capabilities: { cobrowsing: false, files: { accept: false } } } });
    must(ok2xx(v.status) && !!v.body?.id && !!v.body?.access_token, "S2.2", "POST /visitors gives a visitor id and token", `HTTP ${v.status}`);
    state["s2.visitor_id"] = v.body.id;
    state["s2.visitor_access_token"] = v.body.access_token;
    saveState(state);
  }

  console.log("2. Visitor");
  if (args.newVisitor || !state["s2.visitor_id"]) await newVisitor();
  else check("S2.2", "Reusing the saved visitor", "info", state["s2.visitor_id"]!);

  console.log("3. Web chat flag");
  let flag = await glia("GET", "/api/v2/feature-flags?flag=connectors-web-chat", { token: state["s2.visitor_access_token"], headers: { accept: VND } });
  if (flag.status === 401 && !args.newVisitor) {
    console.log("     the saved visitor token was refused, making a new visitor");
    await newVisitor();
    flag = await glia("GET", "/api/v2/feature-flags?flag=connectors-web-chat", { token: state["s2.visitor_access_token"], headers: { accept: VND } });
  }
  const visitorId = state["s2.visitor_id"]!;
  const token = state["s2.visitor_access_token"]!;
  summary.visitor_id = visitorId;
  const enabled = (flag.body?.items ?? []).find((i: any) => i?.id === "connectors-web-chat")?.value;
  must(ok2xx(flag.status) && enabled === true, "S2.3", "connectors-web-chat is on for this account", `HTTP ${flag.status}, value ${JSON.stringify(enabled)}`);

  console.log("4. State socket");
  let interactionId: string | null = null;
  // Glia's docs: a join can answer reason "unavailable" when that server cannot serve state yet.
  // The fix they give is to wait a few seconds and join or connect again. Each attempt connects
  // again with a new ticket, because a ticket is spent by the connect that uses it.
  async function openStateSocket(): Promise<{ socket: PhoenixSocket; join: Awaited<ReturnType<PhoenixSocket["join"]>> }> {
    const ticket = await glia("POST", "/api/v2/interactions/state/auth-tickets", { token });
    must(ok2xx(ticket.status) && !!ticket.body?.ticket, "S2.4a", "State socket ticket", `HTTP ${ticket.status}`);
    const socket = await PhoenixSocket.open("state", ticket.body.websocket_url, { ticket: ticket.body.ticket });
    socket.on((m) => {
      if (m.topic !== "interactions") return;
      if (m.event === "full") onState(m.payload, () => interactionId);
      if (m.event === "outcome") {
        summary.outcomes.push(redact(m.payload));
        console.log(`     outcome ${JSON.stringify(redact(m.payload))}`);
      }
    });
    // Join only. The state channel takes no client messages: one closes every state socket of this visitor.
    const join = await socket.join("interactions", { target: { kind: "external", id: visitorId }, version: "v0", patch: false });
    return { socket, join };
  }
  let { socket: stateSocket, join: stateJoin } = await openStateSocket();
  for (let attempt = 2; attempt <= 5 && stateJoin.status !== "ok" && stateJoin.response?.reason === "unavailable"; attempt++) {
    console.log(`     join answered unavailable, connecting again in 3 s (attempt ${attempt} of 5)`);
    stateSocket.close();
    await sleep(3000);
    ({ socket: stateSocket, join: stateJoin } = await openStateSocket());
  }
  must(stateJoin.status === "ok", "S2.4", "Join the interactions topic", JSON.stringify(redact(stateJoin.response)));

  try {
    console.log("5. Start a chat on the GVA queue");
    const inbound = await glia("POST", "/api/v2/interactions/inbound", {
      token,
      headers: { "user-agent": USER_AGENT },
      body: {
        site_id: siteId,
        criteria: { queue_id: args.queue, medium: { chat: { send: true, receive: true } } },
        capabilities: { one_way_media_change_request: true, web_chat_connector: true },
        replace_existing: true,
      },
    });
    must(inbound.status === 202 && !!inbound.body?.id, "S2.5", "POST /api/v2/interactions/inbound answers 202 with an id", `HTTP ${inbound.status} ${JSON.stringify(redact(inbound.body))}`);
    interactionId = inbound.body.id as string;
    const iid = interactionId;
    summary.interaction_id = iid;
    console.log(`     interaction ${iid}, visitor ${visitorId}`);

    console.log("6. Wait for a chat connection");
    const chat = await waitFor(() => findChat(iid) ?? (interaction(iid)?.stopped_at ? { roomId: "", status: "stopped" } : null), 90_000);
    must(!!chat && chat.status !== "stopped", "S2.6", "The visitor gets a chat connection in a room", chat ? `${chat.status}, room ${chat.roomId}` : `none in 90 s. Last cause: ${view(iid)?.own_last_cause ?? "unknown"}`);

    console.log("7. Room socket");
    const first = await wccTicket(token);
    const wcc = await PhoenixSocket.open("wcc", first.websocketUrl, { ticket: first.ticket });
    let currentRoom = chat!.roomId;
    let currentJoinRef = "";
    wcc.on((m) => {
      if (m.event === "interaction_entry") addEntry(iid, m.payload, "live");
      else if (m.event === "interaction_entries") for (const e of m.payload?.entries ?? []) addEntry(iid, e, "join");
      else if (m.event === "typing") {
        summary.typing.push(redact({ at: new Date().toISOString(), sender: m.payload?.sender, typing: m.payload?.typing }));
        console.log(`     typing ${m.payload?.sender?.kind} ${m.payload?.typing}`);
      } else if (m.event === "phx_close" || m.event === "phx_error") console.log(`     room channel ${m.event} on ${m.topic}`);
    });
    const joined = await joinRoom(wcc, currentRoom);
    currentJoinRef = joined.joinRef;
    must(joined.status === "ok", "S2.7", "Join room:<room_id> on the web chat socket", joined.reason || "ok");

    // S4: a transfer can move the chat to a new room. Follow it, as the reference client does.
    let roomChanges = 0;
    const follow = async () => {
      const next = findChat(iid);
      if (!next || next.roomId === currentRoom) return;
      roomChanges++;
      console.log(`     room changed ${currentRoom} -> ${next.roomId}`);
      wcc.leave(`room:${currentRoom}`, currentJoinRef);
      currentRoom = next.roomId;
      const again = await joinRoom(wcc, currentRoom);
      currentJoinRef = again.joinRef;
    };
    stateListeners.add(() => void follow());

    await sleep(3000);
    const greeting = [...seen.values()].filter((e) => e.senderKind !== "external");
    check("S2.7b", "Entries before the first message (greeting or replay)", "info", `${greeting.length}`);

    console.log("8. Conversation");
    let turn = 0;
    for (const text of args.texts) {
      turn++;
      const sentAt = Date.now();
      const post = await glia("POST", `/api/v2/interactions/${iid}/rooms/${currentRoom}/entries`, { token, headers: { accept: VND }, body: { entry_type: "chat_message", content: text } });
      must(ok2xx(post.status), `S2.8.${turn}`, "POST .../entries accepts a chat message", `HTTP ${post.status} ${JSON.stringify(redact(post.body))}`);
      const reply = await waitFor(() => {
        const replies = [...seen.values()].filter((e) => e.senderKind !== "external" && e.at >= sentAt);
        if (replies.length === 0) return Date.now() - sentAt > args.listenSeconds * 1000 ? { replies, timedOut: true } : null;
        const last = Math.max(...replies.map((e) => e.at));
        return Date.now() - last > 8000 || Date.now() - sentAt > args.listenSeconds * 1000 ? { replies, timedOut: false } : null;
      }, (args.listenSeconds + 10) * 1000);
      const replies = reply?.replies ?? [];
      const firstMs = replies.length ? Math.min(...replies.map((e) => e.at)) - sentAt : null;
      check(`S2.9.${turn}`, `A reply to "${text.slice(0, 40)}"`, replies.length ? "pass" : "fail", replies.length ? `${replies.length} entries, first after ${firstMs} ms, from ${[...new Set(replies.map((e) => e.participantKind))].join(", ")}` : `none in ${args.listenSeconds} s`);
    }

    const fromOthers = [...seen.values()].filter((e) => e.senderKind === "user");
    const kinds = [...new Set(fromOthers.map((e) => e.participantKind))];
    check("S2.10", "Sender kinds of non-visitor entries, matched through state", kinds.includes("iva") ? "pass" : "info", kinds.join(", ") || "none");
    const botTyping = summary.typing.filter((t: any) => t?.sender?.kind !== "external").length;
    check("S2.11", "Typing events from the GVA side", "info", `${botTyping}`);
    check("S2.11b", "Repeated entry pushes dropped", "info", `${duplicates}`);
    check("S4.1", "Room changes followed during the run", "info", `${roomChanges}`);

    console.log("9. Replay on a new connection");
    const before = new Set([...seen.values()].filter((e) => e.type === "chat_message").map((e) => e.id));
    const second = await wccTicket(token);
    const replaySocket = await PhoenixSocket.open("wcc-replay", second.websocketUrl, { ticket: second.ticket });
    const replayed = new Set<string>();
    replaySocket.on((m) => {
      if (m.event === "interaction_entries") for (const e of m.payload?.entries ?? []) replayed.add(e.id);
    });
    const replayJoin = await joinRoom(replaySocket, currentRoom);
    await sleep(3000);
    replaySocket.close();
    const missing = [...before].filter((id) => !replayed.has(id));
    check("S2.12", "Rejoining replays every chat message seen", replayJoin.status === "ok" && missing.length === 0 ? "pass" : "fail", `join ${replayJoin.status}, ${replayed.size} replayed, ${missing.length} missing`);

    if (!args.keep) {
      console.log("10. Leave");
      const inter = interaction(iid);
      const leave = await glia("POST", `/api/v2/interactions/${iid}/participants/${inter?.own_participant_id}/actions`, { token, body: { type: "leave" } });
      const left = await waitFor(() => {
        const v = view(iid);
        return !v || v.stopped_at || v.own_status === "stopped" ? true : null;
      }, 20_000);
      check("S2.13", "The leave action ends the visitor's part", leave.status === 202 && left ? "pass" : "fail", `HTTP ${leave.status}, state ${JSON.stringify(view(iid))}`);
    }
    wcc.close();
  } finally {
    stateSocket.close();
  }
}

const args = parseArgs(process.argv.slice(2));
let exitCode = 0;
try {
  await run(args);
} catch (error) {
  exitCode = 1;
  console.error(`! ${error instanceof Error ? error.message : String(error)}`);
} finally {
  const file = join(ROOT, "data", "spike", `s2-${summary.started_at.replace(/[:.]/g, "-")}.json`);
  mkdirSync(join(ROOT, "data", "spike"), { recursive: true });
  writeFileSync(file, JSON.stringify(summary, null, 2), { mode: 0o600 });
  const failed = summary.checks.filter((c) => c.result === "fail").length;
  console.log(`\n${summary.checks.length} checks, ${failed} failed. Summary: ${file}`);
  if (failed) exitCode = 1;
}
process.exit(exitCode);
