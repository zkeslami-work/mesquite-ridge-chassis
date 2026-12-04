// Runtime configuration, read once from environment variables.
// See .env.example for every variable and what it does.

export interface Config {
  /** The public HTTPS origin Personal Agents use, e.g. https://mesquite-ridge-cu.onrender.com */
  publicOrigin: string;
  /** organization.domain: the host of publicOrigin, with its port when it isn't 443. */
  domain: string;
  /** The Company identifier: the Session JWT audience (spec 3.2). */
  companyIdentifier: string;
  port: number;
  /** SQLite file path, or ":memory:". */
  databasePath: string;
  /** Development only: allow http:// and private addresses for metadata fetches. Never on Render. */
  allowInsecureDev: boolean;
  /** Password for the /console page (HTTP basic auth, any username). Empty disables the console. */
  consoleToken: string;
  /** Optional comma-separated allowlist of client_id URLs. Empty accepts any verified Personal Agent. */
  allowedClientIds: string[];
  /** Optional comma-separated blocklist of client_id URLs. */
  blockedClientIds: string[];
  /** Serve the validator's test Personal Agent identity at /dev/test-pa/ from this folder. */
  testPaDir: string;
  /**
   * The same two public files as JSON text, for hosts with no copy of .poppy/ (Render).
   * They win over testPaDir. Both are public keys and metadata, never the private key.
   */
  testPaAgentJson: string;
  testPaJwksJson: string;
  /** Longest `wait` the conversation endpoint holds a request, in seconds. */
  maxWaitSeconds: number;
  /**
   * Shared secret Glia sends in the x-mesquite-webhook-secret header on engagement webhooks.
   * Queue tickets register it. Empty turns the receiver off.
   */
  gliaWebhookSecret: string;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function originToDomain(origin: string): string {
  const url = new URL(origin);
  // URL.host drops the default port for the scheme, so https://x:443 becomes "x".
  return url.host.toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const port = Number(env.PORT ?? 8787);
  // Render sets RENDER_EXTERNAL_URL to the service's https://<name>.onrender.com URL.
  const publicOrigin = (overrides.publicOrigin ?? (env.PUBLIC_ORIGIN || env.RENDER_EXTERNAL_URL) ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const url = new URL(publicOrigin);
  const allowInsecureDev = overrides.allowInsecureDev ?? env.ALLOW_INSECURE_DEV === "1";
  if (url.protocol !== "https:" && !allowInsecureDev) {
    throw new Error(`PUBLIC_ORIGIN must be https (got ${publicOrigin}). Set ALLOW_INSECURE_DEV=1 only for local development.`);
  }
  const domain = originToDomain(publicOrigin);
  return {
    publicOrigin,
    domain,
    // No issuer yet (milestone M1), so the identifier is https://{domain}. In M3 the issuer is the
    // same origin, so the identifier, User IDs and Sessions do not change when sign-in is added.
    companyIdentifier: `${url.protocol}//${domain}`,
    port,
    databasePath: env.DATABASE_PATH ?? "data/chassis.sqlite",
    allowInsecureDev,
    consoleToken: env.CONSOLE_TOKEN ?? "",
    allowedClientIds: list(env.ALLOWED_CLIENT_IDS),
    blockedClientIds: list(env.BLOCKED_CLIENT_IDS),
    testPaDir: env.TEST_PA_DIR ?? "",
    testPaAgentJson: env.TEST_PA_AGENT_JSON ?? "",
    testPaJwksJson: env.TEST_PA_JWKS_JSON ?? "",
    maxWaitSeconds: Number(env.MAX_WAIT_SECONDS ?? 25),
    gliaWebhookSecret: env.GLIA_WEBHOOK_SECRET ?? "",
    ...overrides,
  };
}
