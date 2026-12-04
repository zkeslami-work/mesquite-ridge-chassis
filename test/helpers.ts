// Starts the app in-process on a random port, with an in-memory store and a metadata fetcher that
// serves test Personal Agent identities instead of fetching over the network.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, type App } from "../src/app.ts";
import { EchoAgent } from "../src/agents/echo.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { CompanyAgent } from "../src/poppy/conversations.ts";
import { Store } from "../src/store.ts";
import { makeIdentity, TestPa, type PaIdentity } from "./pa/client.ts";

export interface Harness {
  origin: string;
  config: Config;
  store: Store;
  app: App;
  documents: Map<string, unknown>;
  newIdentity(name: string): Promise<PaIdentity>;
  newPa(identity?: PaIdentity, userId?: string): Promise<TestPa>;
  close(): Promise<void>;
}

export async function startHarness(
  options: { agent?: CompanyAgent; makeAgent?: (config: Config, store: Store) => CompanyAgent; config?: Partial<Config> } = {},
): Promise<Harness> {
  let handler: ((req: any, res: any) => Promise<void>) | null = null;
  const server: Server = createServer((req, res) => {
    void handler!(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const config = loadConfig({}, { publicOrigin: origin, allowInsecureDev: true, databasePath: ":memory:", consoleToken: "test-console", ...options.config });
  const store = new Store(":memory:");
  const documents = new Map<string, unknown>();
  const fetchJson = async (url: string) => {
    if (!documents.has(url)) throw new Error(`No test document at ${url}`);
    return structuredClone(documents.get(url));
  };
  const agent = options.makeAgent?.(config, store) ?? options.agent ?? new EchoAgent({ replyDelayMs: 20 });
  const app = createApp({ config, store, fetchJson, agent });
  handler = app.handle;

  async function newIdentity(name: string): Promise<PaIdentity> {
    const identity = await makeIdentity(`https://${name}.agent.test`);
    documents.set(identity.clientId, identity.agentJson);
    documents.set(String(identity.agentJson.jwks_uri), identity.jwksJson);
    return identity;
  }

  let defaultIdentity: PaIdentity | null = null;

  return {
    origin,
    config,
    store,
    app,
    documents,
    newIdentity,
    async newPa(identity?: PaIdentity, userId?: string) {
      if (!identity) defaultIdentity ??= await newIdentity("muse-test");
      return new TestPa({ identity: identity ?? defaultIdentity!, origin, audience: config.companyIdentifier, userId });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
