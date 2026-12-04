// Receives Glia's webhook events for engagements, from the older engagement API.
//
// Production refuses the Interactions API state socket, so the bridge uses queue tickets instead
// (docs/spike-results.md, S2 and S2b). A queue ticket never reports its engagement id for a new
// chat. Glia sends it only in the `engagement.start` webhook, so this service has to receive them.
//
// A queue ticket registers each webhook with a `headers` object, and Glia sends those headers on
// every call (Glia API reference, webhooks). The secret header below is how we know a call came
// from a ticket we made. Payload shapes follow the examples in that reference.

import { timingSafeEqual } from "node:crypto";
import { HttpError } from "../http.ts";
import type { GliaEventRow } from "../store.ts";

export const WEBHOOK_SECRET_HEADER = "x-mesquite-webhook-secret";

/** The events a queue ticket asks for. */
export const WEBHOOK_EVENTS = [
  "engagement.request.failure",
  "engagement.start",
  "engagement.chat.message",
  "engagement.transfer",
  "engagement.end",
];

export function webhookAuthorized(secret: string, given: string | undefined): boolean {
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Pulls the ids we index on out of one event. Throws 400 when it is not a Glia event. */
export function parseGliaEvent(value: unknown): Omit<GliaEventRow, "seq" | "received_at"> {
  const v = (value ?? {}) as Record<string, any>;
  const eventId = str(v.event_id);
  const eventType = str(v.event_type);
  if (!eventId || !eventType) {
    throw new HttpError(400, { error: "invalid_request", error_description: "A Glia event needs event_id and event_type" });
  }
  // engagement.* events carry `engagement`, chat events carry `message`, a failed request carries
  // `engagement_request`. Chat message events have no visitor id.
  const engagementId = str(v.engagement?.id) ?? str(v.message?.engagement_id) ?? str(v.engagement_id);
  const visitorId = str(v.engagement?.visitor_id) ?? str(v.engagement_request?.visitor_id) ?? str(v.visitor_id);
  return { event_id: eventId, event_type: eventType, engagement_id: engagementId, visitor_id: visitorId, payload_json: JSON.stringify(v) };
}
