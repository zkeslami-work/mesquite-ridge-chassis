// Session header checks (spec 5.2, 5.3) and version headers (3.4), probed through GET /poppy/tasks.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SignJWT } from "jose";
import { parseExtensionsHeader } from "../src/poppy/session.ts";
import { startHarness, type Harness } from "./helpers.ts";
import { TestPa } from "./pa/client.ts";

describe("Session header", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => h.close());

  it("accepts a valid Session JWT", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks");
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.excluded_tasks));
  });

  it("rejects a request without the header", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks", { omitSession: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects the wrong audience", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks", { claims: { aud: "https://other.example" } });
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects an htu for another URL and an htm for another method", async () => {
    const pa = await h.newPa();
    assert.equal((await pa.request("GET", "/poppy/tasks", { claims: { htu: `${h.origin}/poppy/other` } })).body.error, "invalid_session");
    assert.equal((await pa.request("GET", "/poppy/tasks", { claims: { htm: "POST" } })).body.error, "invalid_session");
  });

  it("rejects an iat outside the acceptance window", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks", { claims: { iat: Math.floor(Date.now() / 1000) - 600 } });
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects ath without an access token", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks", { claims: { ath: "abc" } });
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects a Session JWT signed directly with the jwks_uri key, without a delegation", async () => {
    const pa = await h.newPa();
    const url = `${h.origin}/poppy/tasks`;
    const jwt = await new SignJWT({ iss: pa.identity.clientId, aud: h.config.companyIdentifier, sid: pa.sid, sub: pa.userId, htm: "GET", htu: url, iat: Math.floor(Date.now() / 1000), jti: "abcdefghijkl" })
      .setProtectedHeader({ typ: "poppy-session+jwt", alg: "ES256", kid: pa.identity.signingKid })
      .sign(pa.identity.signingKey);
    const r = await fetch(url, { headers: { "poppy-session": jwt, "poppy-version": "1.0" } });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "invalid_session");
  });

  it("rejects a kid that is not the delegated key's thumbprint", async () => {
    const pa = await h.newPa();
    const r = await pa.request("GET", "/poppy/tasks", { header: { kid: "not-the-thumbprint" } });
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects a delegation that lasts more than 24 hours", async () => {
    const pa = await h.newPa();
    await pa.delegate(25 * 3600);
    const r = await pa.request("GET", "/poppy/tasks");
    assert.equal(r.body.error, "invalid_session");
  });

  it("rejects a reused jti", async () => {
    const pa = await h.newPa();
    const claims = { jti: "replayed-jti-123456" };
    assert.equal((await pa.request("GET", "/poppy/tasks", { claims })).status, 200);
    assert.equal((await pa.request("GET", "/poppy/tasks", { claims })).body.error, "invalid_session");
  });

  it("rejects a known sid with another User ID", async () => {
    const identity = await h.newIdentity("sid-check");
    const first = new TestPa({ identity, origin: h.origin, audience: h.config.companyIdentifier, sid: "shared_sid_1" });
    const second = new TestPa({ identity, origin: h.origin, audience: h.config.companyIdentifier, sid: "shared_sid_1" });
    assert.equal((await first.request("GET", "/poppy/tasks")).status, 200);
    assert.equal((await second.request("GET", "/poppy/tasks")).body.error, "invalid_session");
  });

  it("rejects client metadata whose client_id is not its URL", async () => {
    const identity = await h.newIdentity("bad-metadata");
    h.documents.set(identity.clientId, { ...identity.agentJson, client_id: "https://elsewhere.test/agent.json" });
    const pa = await h.newPa(identity);
    assert.equal((await pa.request("GET", "/poppy/tasks")).body.error, "invalid_session");
  });

  it("checks Poppy-Version", async () => {
    const pa = await h.newPa();
    pa.version = "";
    assert.equal((await pa.request("GET", "/poppy/tasks")).body.error, "version_unsupported");
    pa.version = "2.0";
    assert.equal((await pa.request("GET", "/poppy/tasks")).body.error, "version_unsupported");
    pa.version = "1.1";
    assert.equal((await pa.request("GET", "/poppy/tasks")).status, 200);
  });

  it("refuses access tokens while there is no issuer (M1)", async () => {
    const pa = await h.newPa();
    pa.accessToken = "made-up-token";
    const r = await pa.request("GET", "/poppy/tasks");
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "invalid_token");
  });
});

describe("Poppy-Extensions parsing", () => {
  it("parses a List of Strings with v parameters", () => {
    assert.deepEqual(parseExtensionsHeader('"operations";v="3", "links";v="1"'), { operations: "3", links: "1" });
  });
  it("declares nothing when the header fails to parse", () => {
    assert.deepEqual(parseExtensionsHeader("operations;v=3"), {});
    assert.deepEqual(parseExtensionsHeader(undefined), {});
  });
});
