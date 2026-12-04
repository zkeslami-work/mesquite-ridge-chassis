// Spike S2b: one chat between a scripted visitor and a GVA, through Glia's older engagement API.
//
// S2 used the Interactions API. Production refuses its state socket, so a server cannot learn the
// chat room there (docs/spike-results.md, S2.4). This spike tries the older route instead.
//
// Every call follows Glia's API reference (docs.glia.com, developer portal), read on 2026-12-04:
//   access tokens       POST /operator_authentication/tokens   (service credential key)
//   visitor             POST /visitors                          (service token, site_id in body)
//   queue tickets       POST /queue_tickets, GET and DELETE /queue_tickets/{id}   (visitor token)
//   engagements         PUT /engagements/{id}/chat_messages/{message_id}          (visitor token)
//                       GET /engagements/{id}/chat_transcript                     (visitor token)
//                       PATCH /engagements/{id} with action "end"                 (visitor token)
//   webhooks            engagement.start, engagement.chat.message, engagement.end, ...
// The chat message and transcript calls are deprecated and supported until 2028-01-01.
//
// A queue ticket never reports the engagement id of a new chat (S2b.4 on 2026-12-04). Glia sends
// it only in the engagement.start webhook. So the ticket registers webhooks that point at the
// public service, and this script reads the stored events back from /dev/glia-events.
//
// Usage:
//   npm run spike:s2b -- [--text "How do I download the Card Suite Lite App"]... [--queue <id>]
//                        [--listen 45] [--keep]
//   --text    a visitor message. Repeat it for more turns.
//   --queue   the GVA queue. Defaults to GLIA_GVA_QUEUE_ID.
//   --listen  seconds to wait for a reply to each message. Default 45.
//   --keep    do not end the engagement at the end.
//
// Needs in .env: GLIA_SITE_ID, GLIA_SERVICE_KEY_ID, GLIA_SERVICE_KEY_SECRET, GLIA_GVA_QUEUE_ID,
// GLIA_WEBHOOK_SECRET (the same value as on Render) and CONSOLE_TOKEN (copied from Render).
// SERVICE_ORIGIN defaults to https://mesquite-ridge-cu.onrender.com.
// Each run makes a new visitor, so an engagement left open by an earlier run cannot get in the way.
// Writes a redacted summary to data/spike/s2b-<time>.json and every Glia call to data/spike/log.jsonl.

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WEBHOOK_EVENTS, WEBHOOK_SECRET_HEADER } from "../../src/glia/webhooks.ts";
import { API_BASE, glia, loadState, redact, ROOT, saveState } from "./lib.ts";

const VND = "application/vnd.salemove.v1+json";
const ACTIVE_TICKET = ["enqueued", "request_sent", "pending_termination"];
const QUIET_MS = 8_000;
const POLL_MS = 1_000;

interface Args {
  texts: string[];
  queue: string;
  listenSeconds: number;
  keep: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { texts: [], queue: process.env.GLIA_GVA_QUEUE_ID ?? "", listenSeconds: 45, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--text") args.texts.push(argv[++i] ?? "");
    else if (a === "--queue") args.queue = argv[++i] ?? "";
    else if (a === "--listen") args.listenSeconds = Number(argv[++i] ?? "45");
    else if (a === "--keep") args.keep = true;
    else throw new Error(`Unknown argument ${a}`);
  }
  if (args.texts.length === 0) args.texts.push("How do I download the Card Suite Lite App");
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
  queue_ticket_id: null as string | null,
  engagement_id: null as string | null,
  checks: [] as Check[],
  ticket_states: [] as string[],
  transcript: [] as unknown[],
  webhook_events: [] as unknown[],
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
const short = (value: unknown) => JSON.stringify(redact(value));

async function run(args: Args): Promise<void> {
  const siteId = env("GLIA_SITE_ID");
  if (!args.queue) throw new Stop("Set GLIA_GVA_QUEUE_ID in .env or pass --queue.");
  const origin = (process.env.SERVICE_ORIGIN || "https://mesquite-ridge-cu.onrender.com").replace(/\/+$/, "");
  const webhookSecret = env("GLIA_WEBHOOK_SECRET");
  const consoleAuth = `Basic ${Buffer.from(`spike:${env("CONSOLE_TOKEN")}`).toString("base64")}`;
  const state = loadState();

  async function serviceEvents(query: string): Promise<{ status: number; events: any[] }> {
    const r = await fetch(`${origin}/dev/glia-events?${query}`, { headers: { authorization: consoleAuth } });
    const body: any = r.ok ? await r.json() : null;
    return { status: r.status, events: body?.events ?? [] };
  }

  console.log(`0. The service's webhook receiver at ${origin}`);
  // An empty JSON object passes the secret check and then fails as "not a Glia event", so a 400
  // proves the secret matches without storing anything.
  const probe = await fetch(`${origin}/glia/webhooks`, {
    method: "POST",
    headers: { "content-type": "application/json", [WEBHOOK_SECRET_HEADER]: webhookSecret },
    body: "{}",
  });
  const probeDetail: Record<number, string> = {
    400: "yes",
    401: "HTTP 401: GLIA_WEBHOOK_SECRET in .env does not match Render",
    404: "HTTP 404: Render has no GLIA_WEBHOOK_SECRET, or runs a deploy without the receiver",
  };
  must(probe.status === 400, "S2b.0a", "The service accepts our webhook secret", probeDetail[probe.status] ?? `HTTP ${probe.status}`);
  const readable = await serviceEvents("visitor_id=none");
  must(readable.status === 200, "S2b.0b", "This script can read stored events", readable.status === 200 ? "yes" : readable.status === 401 ? "HTTP 401: CONSOLE_TOKEN in .env does not match Render" : `HTTP ${readable.status}`);

  console.log("1. Service credential token");
  const service = await glia("POST", "/operator_authentication/tokens", {
    headers: { accept: VND },
    body: { api_key_id: env("GLIA_SERVICE_KEY_ID"), api_key_secret: env("GLIA_SERVICE_KEY_SECRET") },
  });
  must(ok2xx(service.status) && !!service.body?.token, "S2b.1", "A service credential key gives a bearer token", `HTTP ${service.status}`);

  console.log("2. A new visitor");
  const v = await glia("POST", "/visitors", { token: service.body.token, headers: { accept: VND }, body: { site_id: siteId } });
  must(ok2xx(v.status) && !!v.body?.id && !!v.body?.access_token, "S2b.2", "POST /visitors gives a visitor id and token", `HTTP ${v.status}`);
  const visitorId: string = v.body.id;
  state["s2b.visitor_id"] = visitorId;
  state["s2b.visitor_access_token"] = v.body.access_token;
  saveState(state);
  summary.visitor_id = visitorId;
  // The ticket's visitor_authentication held only "Bearer " with no token on 2026-12-04, and Glia
  // refused it. The visitor token works, as the API reference says.
  const auth: Record<string, string> = { accept: VND, authorization: `Bearer ${v.body.access_token}` };

  console.log("3. Queue ticket on the GVA queue, with webhooks to the service");
  const ticket = await glia("POST", "/queue_tickets", {
    headers: auth,
    body: {
      site_id: siteId,
      media: "text",
      queue_ids: [args.queue],
      source: "visitor_integrator",
      webhooks: [{ url: `${origin}/glia/webhooks`, method: "POST", headers: { [WEBHOOK_SECRET_HEADER]: webhookSecret }, events: WEBHOOK_EVENTS }],
    },
  });
  must(ok2xx(ticket.status) && !!ticket.body?.id, "S2b.3", "POST /queue_tickets puts the visitor in the GVA queue", `HTTP ${ticket.status}, state ${ticket.body?.state ?? "?"}`);
  const ticketId: string = ticket.body.id;
  summary.queue_ticket_id = ticketId;

  let engagementId: string | null = null;
  let ended = false;
  try {
    console.log("4. Wait for engagement.start");
    const startedWaiting = Date.now();
    let ticketState: string = ticket.body.state ?? "?";
    summary.ticket_states.push(ticketState);
    let startEvent: any = null;
    let failure: any = null;
    let inactiveSince: number | null = null;
    while (!startEvent && !failure && Date.now() - startedWaiting < 90_000) {
      await sleep(POLL_MS);
      const t = await glia("GET", `/queue_tickets/${ticketId}`, { headers: auth, quiet: true });
      if (ok2xx(t.status) && t.body?.state && t.body.state !== ticketState) {
        ticketState = t.body.state;
        summary.ticket_states.push(ticketState);
        console.log(`     ticket state ${ticketState}`);
      }
      const { events } = await serviceEvents(`visitor_id=${visitorId}`);
      startEvent = events.find((e) => e.event_type === "engagement.start") ?? null;
      failure = events.find((e) => e.event_type === "engagement.request.failure") ?? null;
      // A finished ticket with no webhook after 20 s means the webhook is not coming.
      if (!ACTIVE_TICKET.includes(ticketState)) {
        inactiveSince ??= Date.now();
        if (Date.now() - inactiveSince > 20_000) break;
      }
    }
    const waited = ((Date.now() - startedWaiting) / 1000).toFixed(1);
    engagementId = startEvent?.engagement_id ?? null;
    must(
      !!engagementId,
      "S2b.4",
      "engagement.start arrives with the engagement id",
      engagementId
        ? `after ${waited} s, ticket ${summary.ticket_states.join(" > ")}`
        : failure
          ? `the request failed: ${short(failure.payload?.engagement_request)}`
          : `no engagement.start after ${waited} s, ticket ${summary.ticket_states.join(" > ")}`,
    );
    summary.engagement_id = engagementId;
    check("S2b.4a", "The operator that took it", "info", startEvent.payload?.engagement?.current_sub_engagement?.operator_id ?? "not in the event");

    const seen = new Set<string>();
    const keyOf = (m: any) => m?.id ?? `${m?.created_at}|${m?.message}`;
    async function readTranscript(): Promise<any[]> {
      const r = await glia("GET", `/engagements/${engagementId}/chat_transcript`, { headers: auth, quiet: true });
      if (!ok2xx(r.status) || !Array.isArray(r.body)) {
        must(false, "S2b.6", "GET chat_transcript reads the messages", `HTTP ${r.status} ${short(r.body)}`);
      }
      return r.body;
    }
    function printNew(messages: any[]): any[] {
      const fresh = messages.filter((m) => !seen.has(keyOf(m)));
      for (const m of fresh) {
        seen.add(keyOf(m));
        summary.transcript.push(redact(m));
        const extra = Object.fromEntries(Object.entries(m).filter(([k]) => !["message", "created_at", "delivered_at"].includes(k)));
        console.log(`     [${m.created_at ?? "?"}] ${JSON.stringify(m.message ?? "")}`);
        console.log(`       other fields ${short(extra)}`);
      }
      return fresh;
    }

    console.log("5. Messages already in the engagement, such as a greeting");
    await sleep(3_000);
    printNew(await readTranscript());

    const sent = new Set<string>();
    let turn = 0;
    for (const text of args.texts) {
      turn++;
      console.log(`6.${turn} Send: ${JSON.stringify(text)}`);
      const put = await glia("PUT", `/engagements/${engagementId}/chat_messages/${randomUUID()}`, { headers: auth, body: { content: text } });
      must(ok2xx(put.status), `S2b.5.${turn}`, "PUT chat_messages accepts the visitor message", `HTTP ${put.status} ${short(put.body)}`);
      sent.add(text);

      const sentAt = Date.now();
      let firstReplyMs: number | null = null;
      let lastNewAt = Date.now();
      let replies: any[] = [];
      while (Date.now() - sentAt < args.listenSeconds * 1000) {
        await sleep(POLL_MS);
        const fresh = printNew(await readTranscript());
        // Our own messages show up in the transcript too. Anything else counts as a reply.
        const fromOthers = fresh.filter((m) => !sent.has(m.message));
        if (fresh.length > 0) lastNewAt = Date.now();
        if (fromOthers.length > 0) {
          if (firstReplyMs === null) firstReplyMs = Date.now() - sentAt;
          replies = replies.concat(fromOthers);
        }
        if (firstReplyMs !== null && Date.now() - lastNewAt >= QUIET_MS) break;
      }
      const replyText = replies.map((m) => m.message).filter(Boolean).join(" / ");
      check(
        `S2b.6.${turn}`,
        "The GVA replies, read from the transcript",
        replies.length > 0 ? "pass" : "fail",
        replies.length > 0 ? `first reply after ${((firstReplyMs ?? 0) / 1000).toFixed(1)} s: ${JSON.stringify(replyText).slice(0, 800)}` : `no reply in ${args.listenSeconds} s`,
      );
    }

    console.log("7. The same chat as webhook events");
    const { events } = await serviceEvents(`engagement_id=${engagementId}`);
    summary.webhook_events = events.map((e) => redact(e));
    const chats = events.filter((e) => e.event_type === "engagement.chat.message");
    for (const c of chats) {
      const m = c.payload?.message ?? {};
      console.log(`     ${m.sender?.type ?? "?"} to ${m.target ?? "?"}: ${JSON.stringify(m.content ?? "").slice(0, 200)}`);
    }
    const senders = [...new Set(chats.map((c) => c.payload?.message?.sender?.type ?? "?"))];
    check("S2b.7", "engagement.chat.message webhooks, and how a GVA message is marked", chats.length > 0 ? "pass" : "info", `${chats.length} events, sender types: ${senders.join(", ") || "none"}`);

    if (args.keep) {
      check("S2b.8", "Leaving the engagement open (--keep)", "info", engagementId!);
    } else {
      console.log("8. End the engagement");
      const end = await glia("PATCH", `/engagements/${engagementId}`, { headers: auth, body: { action: "end" } });
      ended = ok2xx(end.status);
      check("S2b.8", "PATCH /engagements/{id} with action end ends it", ended ? "pass" : "fail", `HTTP ${end.status} ${ended ? "" : short(end.body)}`);
      let endEvent: any = null;
      for (let i = 0; i < 10 && !endEvent; i++) {
        await sleep(POLL_MS);
        endEvent = (await serviceEvents(`engagement_id=${engagementId}`)).events.find((e) => e.event_type === "engagement.end") ?? null;
      }
      check("S2b.9", "engagement.end arrives", endEvent ? "pass" : "info", endEvent ? `end_reason ${endEvent.payload?.engagement?.end_reason ?? "?"}` : "not within 10 s");
    }
  } finally {
    // Never leave the visitor waiting in the GVA queue when the run stops early.
    if (!engagementId) {
      const del = await glia("DELETE", `/queue_tickets/${ticketId}`, { headers: auth });
      check("S2b.cleanup", "Cancel the queue ticket", ok2xx(del.status) ? "info" : "fail", `HTTP ${del.status}`);
    } else if (!ended && !args.keep && summary.checks.some((c) => c.result === "fail")) {
      const end = await glia("PATCH", `/engagements/${engagementId}`, { headers: auth, body: { action: "end" } });
      check("S2b.cleanup", "End the engagement after a failure", ok2xx(end.status) ? "info" : "fail", `HTTP ${end.status}`);
    }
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
  const file = join(ROOT, "data", "spike", `s2b-${summary.started_at.replace(/[:.]/g, "-")}.json`);
  mkdirSync(join(ROOT, "data", "spike"), { recursive: true });
  writeFileSync(file, JSON.stringify(summary, null, 2), { mode: 0o600 });
  const failed = summary.checks.filter((c) => c.result === "fail").length;
  console.log(`\n${summary.checks.length} checks, ${failed} failed. Summary: ${file}`);
  if (failed) exitCode = 1;
}
process.exit(exitCode);
