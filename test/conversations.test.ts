// Conversation endpoint behaviour (spec section 8) with the echo agent, plus the discovery documents.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "./helpers.ts";
import { randomId } from "./pa/client.ts";

describe("discovery", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => h.close());

  it("serves poppy.json with organization.domain equal to the serving host", async () => {
    const r = await fetch(`${h.origin}/.well-known/poppy.json`);
    assert.equal(r.status, 200);
    const doc = await r.json();
    assert.equal(doc.protocol_version, "1.0");
    assert.equal(doc.organization.domain, new URL(h.origin).host);
    assert.equal(doc.agent.protocols[0].type, "poppy");
    assert.equal(doc.agent.protocols[0].endpoint, `${h.origin}/poppy/conversations`);
    assert.ok(doc.agent.protocols[0].description.length > 0);
    assert.equal(doc.auth, undefined, "no auth section until the issuer exists (M3)");
  });

  it("returns 404 for protected resource metadata while there is no issuer", async () => {
    assert.equal((await fetch(`${h.origin}/.well-known/oauth-protected-resource`)).status, 404);
  });

  it("answers HEAD on the health check and home page, as uptime monitors send it", async () => {
    for (const path of ["/healthz", "/"]) {
      const r = await fetch(`${h.origin}${path}`, { method: "HEAD" });
      assert.equal(r.status, 200, path);
      assert.equal(await r.text(), "", `${path} has no body`);
    }
  });
});

describe("conversations", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => h.close());

  it("starts a conversation and returns the reply when asked to wait", async () => {
    const pa = await h.newPa();
    const r = await pa.start("What are your branch hours?", { wait: 5 });
    assert.equal(r.status, 201);
    assert.match(r.body.conversation_id, /^cnv_/);
    const types = r.body.events.map((e: any) => e.type);
    assert.ok(types.includes("message"));
    const all = (await pa.readUntilIdle(r.body.conversation_id)).events;
    const reply = all.find((e: any) => e.message?.role === "company");
    assert.ok(reply, "company reply present");
    assert.equal(reply.message.author.type, "agent");
    const first = all.find((e: any) => e.message?.role === "user");
    assert.equal(first.message.text, "What are your branch hours?");
  });

  it("returns the same conversation for a retried first message, and a conflict for a changed body", async () => {
    const pa = await h.newPa();
    const id = randomId("msg_");
    const first = await pa.start("Hello", undefined, id);
    const retry = await pa.start("Hello", undefined, id);
    assert.equal(retry.status, 201);
    assert.equal(retry.body.conversation_id, first.body.conversation_id);
    const conflict = await pa.start("Hello again", undefined, id);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, "request_id_conflict");
  });

  it("sends later messages and reads from a cursor", async () => {
    const pa = await h.newPa();
    const start = await pa.start("First");
    const cid = start.body.conversation_id;
    const firstRead = await pa.readUntilIdle(cid);
    const cursor = firstRead.last.cursor;
    const sent = await pa.send(cid, { author: { type: "agent" }, text: "Second", as_of_cursor: cursor });
    assert.equal(sent.status, 202);
    assert.equal(sent.body.conversation_id, cid);
    const next = await pa.readUntilIdle(cid, cursor);
    assert.ok(next.events.length >= 2);
    assert.ok(!next.events.some((e: any) => firstRead.events.some((f: any) => f.id === e.id)), "no events repeated after the cursor");
    assert.equal(next.last.working, false);
  });

  it("keeps conversations private to their Personal Agent and User", async () => {
    const owner = await h.newPa();
    const cid = (await owner.start("Mine")).body.conversation_id;
    const otherUser = await h.newPa(undefined, randomId("usr_"));
    assert.equal((await otherUser.events(cid)).body.error, "conversation_not_found");
    const otherAgent = await h.newPa(await h.newIdentity("other-agent"), owner.userId);
    assert.equal((await otherAgent.events(cid)).status, 404);
  });

  it("handles a handoff when no person is available", async () => {
    const pa = await h.newPa();
    const cid = (await pa.start("I want to talk to someone")).body.conversation_id;
    await pa.readUntilIdle(cid);
    const r = await pa.action(cid, "handoff");
    assert.equal(r.status, 202);
    const { events, last } = await pa.readUntilIdle(cid);
    const states = events.filter((e: any) => e.type === "state").map((e: any) => e.handoff);
    assert.deepEqual(states.slice(-2), ["pending", "none"]);
    assert.equal(last.responder, "agent");
    assert.ok(events.some((e: any) => e.type === "message" && /available/.test(e.message.text)));
  });

  it("closes a conversation and refuses messages afterwards", async () => {
    const pa = await h.newPa();
    const cid = (await pa.start("Bye soon")).body.conversation_id;
    await pa.readUntilIdle(cid);
    assert.equal((await pa.action(cid, "close")).status, 202);
    const read = await pa.events(cid);
    assert.equal(read.body.closed, true);
    assert.equal(read.body.working, false);
    assert.equal((await pa.send(cid, { author: { type: "agent" }, text: "One more" })).body.error, "conversation_closed");
    assert.equal((await pa.action(cid, "close")).status, 202, "closing again changes nothing");
  });

  it("rejects malformed requests", async () => {
    const pa = await h.newPa();
    const badId = await pa.request("POST", "/poppy/conversations", { body: { id: "has spaces", message: { author: { type: "agent" }, text: "x" } } });
    assert.equal(badId.body.error, "invalid_request");
    const empty = await pa.request("POST", "/poppy/conversations", { body: { id: randomId(), message: { author: { type: "agent" } } } });
    assert.equal(empty.body.error, "invalid_request");
    const cid = (await pa.start("x")).body.conversation_id;
    assert.equal((await pa.events(cid, { cursor: "evt_unknown" })).body.error, "invalid_cursor");
    assert.equal((await pa.events(cid, { wait: "soon" as unknown as number })).body.error, "invalid_request");
  });

  it("opens and closes a Direct Conversation linked to its parent", async () => {
    const pa = await h.newPa();
    const parent = (await pa.start("Help with a charge")).body.conversation_id;
    await pa.readUntilIdle(parent);
    const direct = await pa.request("POST", "/poppy/conversations", {
      body: { id: randomId("msg_"), parent_conversation_id: parent, message: { author: { type: "human" }, text: "Hi, it's me" } },
    });
    assert.equal(direct.status, 201);
    const child = direct.body.conversation_id;
    assert.notEqual(child, parent);
    const blocked = await pa.send(parent, { author: { type: "agent" }, text: "Still here" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "direct_conversation_open");
    assert.equal(blocked.body.conversation_id, child);
    await pa.action(child, "close");
    const parentEvents = (await pa.readUntilIdle(parent)).events.map((e: any) => e.type);
    assert.ok(parentEvents.includes("direct_opened"));
    assert.ok(parentEvents.includes("direct_closed"));
    assert.equal((await pa.send(parent, { author: { type: "agent" }, text: "Back" })).status, 202);
  });

  it("serves excluded tasks with alternatives", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks");
    assert.equal(r.status, 200);
    assert.ok(r.body.excluded_tasks.some((t: any) => t.task === "Send a wire transfer" && t.alternative.references[0].type === "web"));
  });
});

describe("test Personal Agent files", () => {
  it("serves agent.json and jwks.json from inline JSON, and refuses a private key", async () => {
    const publicJwks = JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k" }] });
    const h = await startHarness({ config: { testPaAgentJson: '{"client_id":"https://example.test/dev/test-pa/agent.json"}', testPaJwksJson: publicJwks } });
    try {
      const agent = await fetch(`${h.origin}/dev/test-pa/agent.json`);
      assert.equal(agent.status, 200);
      assert.equal((await agent.json()).client_id, "https://example.test/dev/test-pa/agent.json");
      assert.equal((await fetch(`${h.origin}/dev/test-pa/jwks.json`)).status, 200);
    } finally {
      await h.close();
    }
    const leaky = await startHarness({ config: { testPaJwksJson: JSON.stringify({ keys: [{ kty: "EC", d: "secret" }] }) } });
    try {
      assert.notEqual((await fetch(`${leaky.origin}/dev/test-pa/jwks.json`)).status, 200);
    } finally {
      await leaky.close();
    }
  });

  it("serves nothing when no test identity is configured", async () => {
    const h = await startHarness();
    try {
      assert.equal((await fetch(`${h.origin}/dev/test-pa/agent.json`)).status, 404);
    } finally {
      await h.close();
    }
  });
});
