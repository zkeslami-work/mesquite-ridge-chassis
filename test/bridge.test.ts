// The Glia bridge (M2) against a fake Glia: a PAP conversation goes to a GVA and the GVA's replies
// come back as PAP messages. The fake follows what production did in spike S2b.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createGliaAgent, gliaMessageId, HANDOFF_TEXT } from "../src/glia/bridge.ts";
import { GVA_OPERATOR, startFakeGlia, type FakeGlia } from "./glia-fake.ts";
import { startHarness, type Harness } from "./helpers.ts";

const QUESTION = "How do I download the Card Suite Lite App";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}

const replies = (events: any[]) => events.filter((e) => e.type === "message" && e.message.role === "company").map((e) => e.message);
const states = (events: any[]) => events.filter((e) => e.type === "state");

describe("Glia bridge", () => {
  let fake: FakeGlia;
  let h: Harness;

  beforeEach(async () => {
    fake = await startFakeGlia();
    h = await startHarness({
      config: {
        gliaWebhookSecret: "test-webhook-secret",
        gliaApiBase: fake.apiBase,
        gliaSiteId: "site-1",
        gliaServiceKeyId: "key-1",
        gliaServiceKeySecret: "glu_test",
        gliaQueueId: "queue-1",
        gliaGvaOperatorIds: [GVA_OPERATOR],
      },
      makeAgent: (config, store) => createGliaAgent(config, store, { pollMs: 100, quietMs: 300, replyTimeoutMs: 2000, startTimeoutMs: 1500, greetingTimeoutMs: 600 }),
    });
  });

  afterEach(async () => {
    await h.close();
    await fake.close();
  });

  async function ask(text = QUESTION, requestId?: string) {
    const pa = await h.newPa();
    const started = await pa.start(text, { wait: 5 }, requestId);
    assert.equal(started.status, 201);
    const id = started.body.conversation_id as string;
    const read = await pa.readUntilIdle(id);
    return { pa, id, ...read };
  }

  it("answers with the GVA's reply once, and drops the greeting", async () => {
    const { events, last } = await ask(QUESTION, "msg_card_suite");
    const got = replies(events);
    assert.deepEqual(
      got.map((m) => m.text),
      [`GVA answer to: ${QUESTION}`],
      "one reply: no greeting, no echo of the visitor's own message, no copy from the transcript",
    );
    assert.equal(got[0].author.type, "agent");
    assert.equal(got[0].as_of_request, "msg_card_suite");
    assert.equal(last.working, false);
    assert.deepEqual(fake.visitorMessages, [QUESTION]);
    assert.ok(fake.calls.some((c) => c.startsWith("GET /engagements/")), "the transcript was read too");
  });

  it("sends the first message anyway when the GVA does not greet", async () => {
    fake.greeting = null;
    const { events } = await ask();
    assert.deepEqual(
      replies(events).map((m) => m.text),
      [`GVA answer to: ${QUESTION}`],
    );
  });

  it("gets the reply from the transcript when Glia's webhook never arrives", async () => {
    fake.dropOperatorWebhooks = true;
    const { events } = await ask();
    assert.deepEqual(
      replies(events).map((m) => m.text),
      [`GVA answer to: ${QUESTION}`],
    );
  });

  it("keeps one engagement for later messages, and renews a refused visitor token", async () => {
    const { pa, id, last } = await ask();
    fake.expireNextVisitorToken = true;
    const sent = await pa.send(id, { author: { type: "agent" }, text: "And on Android?" }, { wait: 5 });
    assert.equal(sent.status, 202);
    const { events } = await pa.readUntilIdle(id, last.cursor);
    assert.deepEqual(
      replies(events).map((m) => m.text),
      ["GVA answer to: And on Android?"],
    );
    assert.equal(fake.tickets.size, 1);
    assert.deepEqual(fake.visitorMessages, [QUESTION, "And on Android?"]);
    assert.ok(fake.calls.some((c) => /^POST \/visitors\/[^/]+\/token$/.test(c)), "the visitor token was renewed");
  });

  it("makes the responder human after a transfer to a person, and marks their messages human", async () => {
    const { pa, id, last } = await ask();
    const engagement = fake.onlyEngagement();
    await fake.transfer(engagement.id, "person-1");
    await fake.operatorSays(engagement.id, "person-1", "Hi, this is Sam from Mesquite Ridge.");
    const { events } = await pa.readUntilIdle(id, last.cursor);
    assert.equal(states(events).at(-1).responder, "human");
    const fromSam = replies(events).find((m) => m.text.startsWith("Hi, this is Sam"));
    assert.equal(fromSam.author.type, "human");
    assert.equal(fromSam.as_of_request, undefined);
  });

  it("asks the GVA for a person on handoff, and goes back to none when the GVA answers without a transfer", async () => {
    fake.reply = (text) => (text === HANDOFF_TEXT ? "No one is available right now, but I can keep helping." : `GVA answer to: ${text}`);
    const { pa, id, last } = await ask();
    const handoff = await pa.action(id, "handoff", { wait: 5 });
    assert.equal(handoff.status, 202);
    const { events } = await pa.readUntilIdle(id, last.cursor);
    assert.deepEqual(
      states(events).map((s) => s.handoff),
      ["pending", "none"],
    );
    assert.deepEqual(
      replies(events).map((m) => m.text),
      ["No one is available right now, but I can keep helping."],
    );
    assert.equal(fake.visitorMessages.at(-1), HANDOFF_TEXT);
  });

  it("tells the user and closes when no one takes the chat", async () => {
    fake.autoAccept = false;
    const pa = await h.newPa();
    const started = await pa.start(QUESTION);
    const id = started.body.conversation_id as string;
    await until(() => fake.tickets.size === 1);
    await fake.fail([...fake.tickets.keys()][0]!, "timed_out");
    const { events, last } = await pa.readUntilIdle(id);
    assert.match(replies(events)[0].text, /no one at Mesquite Ridge could take this chat/);
    assert.equal(last.closed, true);
  });

  it("gives up, cancels the ticket and closes when engagement.start never comes", async () => {
    fake.dropStart = true;
    const { events, last } = await ask();
    assert.match(replies(events)[0].text, /didn't pick up this chat/);
    assert.equal(last.closed, true);
    await until(() => fake.calls.some((c) => c.startsWith("DELETE /queue_tickets/")));
  });

  it("closes the conversation when Glia ends the engagement", async () => {
    const { pa, id } = await ask();
    await fake.end(fake.onlyEngagement().id);
    const r = await pa.events(id);
    assert.equal(r.body.closed, true);
    assert.equal((await pa.send(id, { author: { type: "agent" }, text: "Hello?" })).status, 409);
  });

  it("ends the engagement when the personal agent closes the conversation", async () => {
    const { pa, id } = await ask();
    const engagement = fake.onlyEngagement();
    assert.equal((await pa.action(id, "close")).status, 202);
    await until(() => fake.calls.includes(`PATCH /engagements/${engagement.id}`));
  });

  it("cancels the queue ticket when the personal agent closes before anyone takes the chat", async () => {
    fake.autoAccept = false;
    const pa = await h.newPa();
    const id = (await pa.start(QUESTION)).body.conversation_id as string;
    await until(() => fake.tickets.size === 1 && h.store.gliaLink(id)?.queue_ticket_id != null);
    assert.equal((await pa.action(id, "close")).status, 202);
    await until(() => [...fake.tickets.values()][0]!.state === "canceled");
  });
});

describe("gliaMessageId", () => {
  it("gives the same UUID for the same conversation and request, and a new one otherwise", () => {
    const a = gliaMessageId("cnv_1", "msg_1");
    assert.equal(a, gliaMessageId("cnv_1", "msg_1"));
    assert.notEqual(a, gliaMessageId("cnv_1", "msg_2"));
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
