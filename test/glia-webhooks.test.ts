// The Glia webhook receiver: who may post, what is stored, and how the spike reads it back.
// Payloads follow the examples in Glia's API reference (webhooks).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "./helpers.ts";

const SECRET = "test-webhook-secret";
const VISITOR = "eace7e6a-7e09-492b-84a4-150a7b894353";
const ENGAGEMENT = "c71379b7-4e32-4dd4-a549-04f90f959dd5";

const start = {
  account_id: "e860d4c4-d888-443c-89d0-63d6bee0fddf",
  event_type: "engagement.start",
  event_id: "evt-start-1",
  dispatched_at: "2026-12-04T00:00:00.0Z",
  engagement: { id: ENGAGEMENT, visitor_id: VISITOR, current_sub_engagement: { operator_id: "31d03cfa-e563-436c-818a-e3242138bd94" } },
};
const chat = {
  event_type: "engagement.chat.message",
  event_id: "evt-chat-1",
  message: { id: "388c4a1f", engagement_id: ENGAGEMENT, content: "Open the App Store and search for Card Suite Lite.", sender: { type: "operator" }, target: "visitor" },
};

function post(h: Harness, body: unknown, secret?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== undefined) headers["x-mesquite-webhook-secret"] = secret;
  return fetch(`${h.origin}/glia/webhooks`, { method: "POST", headers, body: JSON.stringify(body) });
}

function readEvents(h: Harness, query: string, password = "test-console") {
  const auth = Buffer.from(`any:${password}`).toString("base64");
  return fetch(`${h.origin}/dev/glia-events?${query}`, { headers: { authorization: `Basic ${auth}` } });
}

describe("Glia webhooks", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ config: { gliaWebhookSecret: SECRET } });
  });
  after(async () => h.close());

  it("refuses a call without the secret header, or with the wrong one", async () => {
    assert.equal((await post(h, start)).status, 401);
    assert.equal((await post(h, start, "wrong")).status, 401);
    assert.equal(h.store.gliaEvents({}).length, 0);
  });

  it("refuses a body that is not a Glia event", async () => {
    assert.equal((await post(h, { hello: "world" }, SECRET)).status, 400);
  });

  it("stores events once, and finds chat messages through the visitor's engagement", async () => {
    assert.equal((await post(h, start, SECRET)).status, 200);
    assert.equal((await post(h, start, SECRET)).status, 200, "Glia may send an event again");
    assert.equal((await post(h, chat, SECRET)).status, 200);

    const r = await readEvents(h, `visitor_id=${VISITOR}`);
    assert.equal(r.status, 200);
    const { events } = await r.json();
    assert.deepEqual(
      events.map((e: any) => e.event_type),
      ["engagement.start", "engagement.chat.message"],
    );
    assert.equal(events[0].engagement_id, ENGAGEMENT);
    assert.equal(events[1].payload.message.content, chat.message.content);

    const later = await (await readEvents(h, `visitor_id=${VISITOR}&after=${events[0].seq}`)).json();
    assert.deepEqual(later.events.map((e: any) => e.event_id), ["evt-chat-1"]);
  });

  it("needs the console password to read events", async () => {
    assert.equal((await readEvents(h, `visitor_id=${VISITOR}`, "wrong")).status, 401);
  });
});

describe("Glia webhooks without a secret", () => {
  it("are switched off", async () => {
    const h = await startHarness();
    try {
      assert.equal((await post(h, start, "")).status, 404);
    } finally {
      await h.close();
    }
  });
});
