// A minimal test Personal Agent. It signs delegations and Session JWTs the way spec 5.2 describes,
// so tests and scripted runs exercise the same checks Muse's requests go through.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from "jose";

export interface PaIdentity {
  clientId: string;
  /** The ES256 key from jwks.json that signs delegations. */
  signingKey: CryptoKey;
  signingKid: string;
  agentJson: Record<string, unknown>;
  jwksJson: { keys: JWK[] };
}

/** Makes a throwaway identity for in-process tests. `baseUrl` hosts agent.json and jwks.json. */
export async function makeIdentity(baseUrl: string): Promise<PaIdentity> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const kid = (await calculateJwkThumbprint(publicJwk)).slice(0, 16);
  const clientId = `${baseUrl}/agent.json`;
  return {
    clientId,
    signingKey: privateKey,
    signingKid: kid,
    agentJson: {
      client_id: clientId,
      client_name: "Mesquite Ridge test agent",
      jwks_uri: `${baseUrl}/jwks.json`,
      redirect_uris: [`${baseUrl}/callback`],
      token_endpoint_auth_method: "private_key_jwt",
    },
    jwksJson: { keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] },
  };
}

/** Loads the identity the kit validator's `keygen` wrote to `.poppy/`. */
export async function loadIdentity(dir: string): Promise<PaIdentity & { userIds: Record<string, string> }> {
  const privateJwk = JSON.parse(readFileSync(join(dir, "private-key.jwk"), "utf8")) as JWK;
  const agentJson = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8")) as Record<string, unknown>;
  const jwksJson = JSON.parse(readFileSync(join(dir, "jwks.json"), "utf8")) as { keys: JWK[] };
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { client_id: string; user_ids?: Record<string, string> };
  return {
    clientId: config.client_id,
    signingKey: (await importJWK(privateJwk, "ES256")) as CryptoKey,
    signingKid: privateJwk.kid!,
    agentJson,
    jwksJson,
    userIds: config.user_ids ?? {},
  };
}

export function randomId(prefix = ""): string {
  return `${prefix}${randomBytes(12).toString("base64url")}`;
}

export interface PaResponse {
  status: number;
  body: any;
  headers: Headers;
}

export class TestPa {
  readonly identity: PaIdentity;
  readonly origin: string;
  readonly audience: string;
  readonly userId: string;
  sid: string;
  version = "1.0";
  extensions: string | undefined;
  accessToken: string | undefined;
  private delegated: { key: CryptoKey; kid: string; delegation: string } | null = null;

  constructor(options: { identity: PaIdentity; origin: string; audience: string; userId?: string; sid?: string }) {
    this.identity = options.identity;
    this.origin = options.origin.replace(/\/+$/, "");
    this.audience = options.audience;
    this.userId = options.userId ?? randomId("usr_");
    this.sid = options.sid ?? randomId();
  }

  /** A new delegated key and delegation, as a Personal Agent would make for one User ID (5.2). */
  async delegate(lifetimeSeconds = 3600): Promise<void> {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const now = Math.floor(Date.now() / 1000);
    const delegation = await new SignJWT({ cnf: { jwk: publicJwk } })
      .setProtectedHeader({ alg: "ES256", typ: "poppy-delegation+jwt", kid: this.identity.signingKid })
      .setIssuer(this.identity.clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + lifetimeSeconds)
      .setJti(randomId())
      .sign(this.identity.signingKey);
    this.delegated = { key: privateKey, kid: await calculateJwkThumbprint(publicJwk, "sha256"), delegation };
  }

  async sessionJwt(method: string, url: string, overrides: Record<string, unknown> = {}, headerOverrides: Record<string, unknown> = {}): Promise<string> {
    if (!this.delegated) await this.delegate();
    const u = new URL(url);
    const claims: Record<string, unknown> = {
      iss: this.identity.clientId,
      aud: this.audience,
      sid: this.sid,
      sub: this.userId,
      htm: method,
      htu: `${u.protocol}//${u.host}${u.pathname}`,
      iat: Math.floor(Date.now() / 1000),
      jti: randomId(),
    };
    if (this.accessToken) claims.ath = createHash("sha256").update(this.accessToken).digest("base64url");
    Object.assign(claims, overrides);
    for (const [k, v] of Object.entries(claims)) if (v === undefined) delete claims[k];
    return new SignJWT(claims)
      .setProtectedHeader({ typ: "poppy-session+jwt", alg: "ES256", kid: this.delegated!.kid, poppy_dlg: this.delegated!.delegation, ...headerOverrides })
      .sign(this.delegated!.key);
  }

  async request(
    method: "GET" | "POST",
    path: string,
    options: { body?: unknown; query?: Record<string, string | number>; claims?: Record<string, unknown>; header?: Record<string, unknown>; omitSession?: boolean } = {},
  ): Promise<PaResponse> {
    const url = new URL(`${this.origin}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { accept: "application/json" };
    if (!options.omitSession) headers["poppy-session"] = await this.sessionJwt(method, url.toString(), options.claims, options.header);
    if (this.version) headers["poppy-version"] = this.version;
    if (this.extensions) headers["poppy-extensions"] = this.extensions;
    if (this.accessToken) headers.authorization = `Bearer ${this.accessToken}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(url, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: response.status, body, headers: response.headers };
  }

  // Conversation helpers (spec 8.2).

  start(text: string, query?: Record<string, string | number>, id = randomId("msg_")): Promise<PaResponse> {
    return this.request("POST", "/poppy/conversations", { body: { id, message: { author: { type: "agent" }, text } }, query });
  }

  send(conversationId: string, message: Record<string, unknown>, query?: Record<string, string | number>, id = randomId("msg_")): Promise<PaResponse> {
    return this.request("POST", `/poppy/conversations/${conversationId}/messages`, { body: { id, message }, query });
  }

  events(conversationId: string, query?: Record<string, string | number>): Promise<PaResponse> {
    return this.request("GET", `/poppy/conversations/${conversationId}/events`, { query });
  }

  action(conversationId: string, action: "handoff" | "handoff/cancel" | "close", query?: Record<string, string | number>, id = randomId("req_")): Promise<PaResponse> {
    return this.request("POST", `/poppy/conversations/${conversationId}/${action}`, { body: { id }, query });
  }

  /** Reads until `working` is false, collecting events (8.5). */
  async readUntilIdle(conversationId: string, cursor?: string, maxRounds = 10): Promise<{ events: any[]; last: any }> {
    const events: any[] = [];
    let last: any = null;
    let current = cursor;
    for (let i = 0; i < maxRounds; i++) {
      const query: Record<string, string | number> = { wait: 10 };
      if (current) query.cursor = current;
      const response = await this.events(conversationId, query);
      if (response.status !== 200) throw new Error(`events read failed: ${response.status} ${JSON.stringify(response.body)}`);
      last = response.body;
      events.push(...last.events);
      current = last.cursor ?? current;
      if (!last.has_more && !last.working) break;
    }
    return { events, last };
  }
}
