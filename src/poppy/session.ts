// Verifies the Poppy-Session header (spec 5.2, 5.3) and the version headers (3.4).
// Order follows the kit's patterns/session-header.md:
//   1. client metadata and jwks_uri   2. delegation   3. Session JWT signature and kid
//   4. typ, aud, htm/htu, iat         5. ath           6. Session record   7. Poppy-Version

import { createHash } from "node:crypto";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
  type JSONWebKeySet,
} from "jose";
import type { Config } from "../config.ts";
import { HttpError } from "../http.ts";
import type { SessionRow, Store } from "../store.ts";
import { MetadataError, type JsonFetcher } from "./metadata.ts";

export const SERVED_MAJOR = 1;
export const SERVED_VERSION = "1.0";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const ACCEPT_WINDOW_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;

export interface VerifiedSession {
  clientId: string;
  sid: string;
  userId: string;
  agentId: string | null;
  clientName: string | null;
  poppyVersion: string;
  /** Extension name to declared version, from Poppy-Extensions. */
  extensions: Record<string, string>;
  session: SessionRow;
}

function invalidSession(description: string): HttpError {
  return new HttpError(400, { error: "invalid_session", error_description: description });
}

/** Parses an RFC 9651 List of Strings with a `v` parameter, e.g. `"operations";v="3", "links";v="1"`. */
export function parseExtensionsHeader(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value) return result;
  const item = /\s*"([^"\\]*)"((?:\s*;\s*[a-z*][a-z0-9_.*-]*(?:=(?:"[^"\\]*"|[A-Za-z0-9_.:*/+-]+))?)*)\s*(?:,|$)/y;
  let index = 0;
  while (index < value.length) {
    item.lastIndex = index;
    const match = item.exec(value);
    if (!match) return {}; // A header that fails to parse declares no extensions (3.4).
    const params = match[2];
    const v = params.match(/;\s*v="([^"\\]*)"/);
    if (v) result[match[1]] = v[1];
    index = item.lastIndex;
  }
  return result;
}

export function isCompatibleVersion(version: string | undefined): boolean {
  if (!version || !/^\d+\.\d+$/.test(version)) return false;
  return Number(version.split(".")[0]) === SERVED_MAJOR;
}

function sha256Base64url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function sameDomain(a: URL, b: URL): boolean {
  // Spec 4.1: jwks_uri MUST be on the same domain as client_id. We accept the same host, or hosts
  // that share their last two labels. This is an approximation of "same domain" for the prototype.
  if (a.hostname === b.hostname) return true;
  const tail = (h: string) => h.split(".").slice(-2).join(".");
  return tail(a.hostname) === tail(b.hostname);
}

interface ClientInfo {
  clientName: string | null;
  jwks: JSONWebKeySet;
}

export class SessionVerifier {
  private readonly config: Config;
  private readonly store: Store;
  private readonly fetchJson: JsonFetcher;
  private readonly delegationCache = new Map<string, { jwk: JWK; exp: number }>();
  private readonly replayCache = new Map<string, number>();

  constructor(config: Config, store: Store, fetchJson: JsonFetcher) {
    this.config = config;
    this.store = store;
    this.fetchJson = fetchJson;
  }

  private async loadClient(clientId: string, fresh = false): Promise<ClientInfo> {
    if (this.config.blockedClientIds.includes(clientId)) throw invalidSession("This Personal Agent is not accepted");
    if (this.config.allowedClientIds.length > 0 && !this.config.allowedClientIds.includes(clientId)) {
      throw invalidSession("This Personal Agent is not on the allowlist");
    }
    let metadata: Record<string, unknown>;
    try {
      metadata = (await this.fetchJson(clientId, { fresh })) as Record<string, unknown>;
    } catch (error) {
      throw invalidSession(`Could not fetch client metadata: ${(error as Error).message}`);
    }
    if (!metadata || typeof metadata !== "object" || metadata.client_id !== clientId) {
      throw invalidSession("Client metadata client_id does not equal the URL it was fetched from");
    }
    const jwksUri = metadata.jwks_uri;
    if (typeof jwksUri !== "string") throw invalidSession("Client metadata has no jwks_uri");
    let jwksUrl: URL;
    try {
      jwksUrl = new URL(jwksUri);
    } catch {
      throw invalidSession("jwks_uri is not a URL");
    }
    if (!sameDomain(new URL(clientId), jwksUrl)) throw invalidSession("jwks_uri is not on the client_id's domain");
    let jwks: JSONWebKeySet;
    try {
      jwks = (await this.fetchJson(jwksUri, { fresh })) as JSONWebKeySet;
    } catch (error) {
      if (error instanceof MetadataError) throw invalidSession(`Could not fetch jwks_uri: ${error.message}`);
      throw error;
    }
    if (!jwks || !Array.isArray(jwks.keys)) throw invalidSession("jwks_uri did not return a key set");
    if (jwks.keys.some((k) => "d" in k)) throw invalidSession("jwks_uri contains private key members");
    return { clientName: typeof metadata.client_name === "string" ? metadata.client_name : null, jwks };
  }

  private async verifyDelegation(delegation: string, iss: string): Promise<{ jwk: JWK; clientName: string | null }> {
    const cacheKey = sha256Base64url(delegation);
    const now = Math.floor(Date.now() / 1000);
    let client = await this.loadClient(iss);
    const cached = this.delegationCache.get(cacheKey);
    if (cached && cached.exp > now) return { jwk: cached.jwk, clientName: client.clientName };

    const verifyWith = async (info: ClientInfo) =>
      jwtVerify(delegation, createLocalJWKSet(info.jwks), {
        algorithms: ["ES256", "PS384"],
        typ: "poppy-delegation+jwt",
        clockTolerance: CLOCK_SKEW_SECONDS,
      });

    let payload;
    try {
      ({ payload } = await verifyWith(client));
    } catch (error) {
      // A key we don't know may be a rotated key: fetch the key set once more, bypassing the cache.
      if ((error as { code?: string }).code === "ERR_JWKS_NO_MATCHING_KEY") {
        client = await this.loadClient(iss, true);
        try {
          ({ payload } = await verifyWith(client));
        } catch (retryError) {
          throw invalidSession(`Delegation failed verification: ${(retryError as Error).message}`);
        }
      } else {
        throw invalidSession(`Delegation failed verification: ${(error as Error).message}`);
      }
    }
    if (payload.iss !== iss) throw invalidSession("Delegation iss does not match the Session JWT iss");
    if (typeof payload.iat !== "number" || typeof payload.exp !== "number") throw invalidSession("Delegation needs iat and exp");
    if (payload.exp - payload.iat > 24 * 3600) throw invalidSession("Delegation lasts more than 24 hours");
    const cnf = payload.cnf as { jwk?: JWK } | undefined;
    const jwk = cnf?.jwk;
    if (!jwk || typeof jwk !== "object") throw invalidSession("Delegation has no cnf.jwk");
    if ("d" in jwk) throw invalidSession("Delegated key contains private key members");
    if (jwk.kty !== "EC" || jwk.crv !== "P-256") throw invalidSession("Delegated key must be an EC P-256 key for ES256");
    this.delegationCache.set(cacheKey, { jwk, exp: payload.exp });
    return { jwk, clientName: client.clientName };
  }

  private checkReplay(jti: string, iat: number): void {
    // Per-server, in-memory replay cache (kit pattern: the cheap option). Entries live for the window.
    const now = Math.floor(Date.now() / 1000);
    for (const [key, expires] of this.replayCache) if (expires < now) this.replayCache.delete(key);
    if (this.replayCache.has(jti)) throw invalidSession("Session JWT jti was already used");
    this.replayCache.set(jti, iat + ACCEPT_WINDOW_SECONDS + CLOCK_SKEW_SECONDS);
  }

  /**
   * Verifies the request's Session header. `accessToken` is the bearer token, when the request has one.
   * `tokenClientId` is the client_id the token was issued to (milestone M3 sets it).
   */
  async verify(input: {
    method: string;
    pathname: string;
    sessionHeader: string | undefined;
    poppyVersion: string | undefined;
    poppyExtensions: string | undefined;
    accessToken?: string;
    tokenClientId?: string;
  }): Promise<VerifiedSession> {
    const jwt = input.sessionHeader;
    if (!jwt) throw invalidSession("Missing Poppy-Session header");

    let header: ReturnType<typeof decodeProtectedHeader>;
    let claims: ReturnType<typeof decodeJwt>;
    try {
      header = decodeProtectedHeader(jwt);
      claims = decodeJwt(jwt);
    } catch {
      throw invalidSession("Poppy-Session is not a JWT");
    }
    if (header.typ !== "poppy-session+jwt") throw invalidSession("Session JWT typ must be poppy-session+jwt");
    if (header.alg !== "ES256") throw invalidSession("Session JWT alg must be ES256");
    const delegation = (header as Record<string, unknown>).poppy_dlg;
    if (typeof delegation !== "string") throw invalidSession("Session JWT has no poppy_dlg delegation");
    const iss = claims.iss;
    if (typeof iss !== "string" || !iss.startsWith("http")) throw invalidSession("Session JWT iss must be the client_id URL");

    // Steps 1 and 2: client metadata, jwks_uri, delegation.
    const { jwk, clientName } = await this.verifyDelegation(delegation, iss);

    // Step 3: the Session JWT is signed by the delegated key, and kid is that key's thumbprint.
    const thumbprint = await calculateJwkThumbprint(jwk, "sha256");
    if (header.kid !== thumbprint) throw invalidSession("Session JWT kid is not the delegated key's thumbprint");
    const key = await importJWK(jwk, "ES256");
    let payload;
    try {
      ({ payload } = await jwtVerify(jwt, key, { algorithms: ["ES256"], typ: "poppy-session+jwt" }));
    } catch (error) {
      throw invalidSession(`Session JWT failed verification: ${(error as Error).message}`);
    }

    // Step 4: claims.
    if (typeof payload.aud !== "string" || payload.aud !== this.config.companyIdentifier) {
      throw invalidSession(`Session JWT aud must be ${this.config.companyIdentifier}`);
    }
    const sid = payload.sid;
    const sub = payload.sub;
    const agentId = payload.agent_id;
    const htm = payload.htm;
    const htu = payload.htu;
    const iat = payload.iat;
    const jti = payload.jti;
    if (typeof sid !== "string" || !ID_PATTERN.test(sid)) throw invalidSession("Session JWT sid is missing or malformed");
    if (typeof sub !== "string" || sub.length === 0 || sub.length > 256) throw invalidSession("Session JWT sub is missing");
    if (agentId !== undefined && (typeof agentId !== "string" || agentId.length === 0)) throw invalidSession("agent_id is malformed");
    if (typeof jti !== "string" || jti.length < 8) throw invalidSession("Session JWT jti is missing");
    if (typeof iat !== "number") throw invalidSession("Session JWT iat is missing");
    const now = Math.floor(Date.now() / 1000);
    if (iat > now + CLOCK_SKEW_SECONDS || iat < now - ACCEPT_WINDOW_SECONDS - CLOCK_SKEW_SECONDS) {
      throw invalidSession("Session JWT iat is outside the acceptance window");
    }
    if (typeof htm !== "string" || htm !== input.method) throw invalidSession("Session JWT htm does not match the request method");
    let htuNormalized: string;
    try {
      const u = new URL(String(htu));
      htuNormalized = `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      throw invalidSession("Session JWT htu is not a URL");
    }
    const expected = `${this.config.publicOrigin}${input.pathname}`;
    if (htuNormalized !== expected) throw invalidSession(`Session JWT htu does not match the request URL (${expected})`);

    // Step 5: ath binds the JWT to the access token.
    if (input.accessToken) {
      if (payload.ath !== sha256Base64url(input.accessToken)) throw invalidSession("Session JWT ath does not match the access token");
      if (input.tokenClientId !== undefined && input.tokenClientId !== iss) {
        throw invalidSession("The access token was issued to another client_id");
      }
    } else if (payload.ath !== undefined) {
      throw invalidSession("Session JWT has ath but the request has no access token");
    }

    this.checkReplay(jti, iat);

    // Step 6: the Session record, keyed by client_id, sid and User ID.
    let session = this.store.getSession(iss, sid);
    if (session) {
      if (session.user_id !== sub || (session.agent_id ?? null) !== ((agentId as string | undefined) ?? null)) {
        throw invalidSession("This sid belongs to another User ID or Agent ID");
      }
      if (session.ended_at) throw new HttpError(400, { error: "session_ended" });
    } else {
      session = this.store.createSession(iss, sid, sub, (agentId as string | undefined) ?? null);
    }

    // Step 7: versions.
    if (!isCompatibleVersion(input.poppyVersion)) throw new HttpError(400, { error: "version_unsupported" });

    return {
      clientId: iss,
      sid,
      userId: sub,
      agentId: (agentId as string | undefined) ?? null,
      clientName,
      poppyVersion: input.poppyVersion!,
      extensions: parseExtensionsHeader(input.poppyExtensions),
      session,
    };
  }
}
