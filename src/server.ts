// Entry point: `npm start`. Configuration comes from environment variables (see .env.example).

import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { EchoAgent } from "./agents/echo.ts";
import { gliaConfigured, loadConfig } from "./config.ts";
import { createGliaAgent } from "./glia/bridge.ts";
import { createMetadataFetcher } from "./poppy/metadata.ts";
import { Store } from "./store.ts";

const config = loadConfig();
const store = new Store(config.databasePath);
const fetchJson = createMetadataFetcher({ allowInsecureDev: config.allowInsecureDev });
// AGENT=glia or AGENT=echo picks one. With neither, the bridge runs when every Glia setting is there.
if (config.agent === "glia" && !gliaConfigured(config)) throw new Error("AGENT=glia needs every GLIA_ setting and GLIA_WEBHOOK_SECRET. See .env.example.");
// Glia can only send webhooks to a public https origin, so a local http run picks echo on its own.
const useGlia = config.agent === "glia" || (config.agent !== "echo" && gliaConfigured(config) && config.publicOrigin.startsWith("https://"));
const agent = useGlia ? createGliaAgent(config, store) : new EchoAgent();
const app = createApp({ config, store, fetchJson, agent });

const server = createServer((req, res) => {
  app.handle(req, res).catch((error) => {
    console.error("[server] request failed:", error);
    if (!res.headersSent) res.writeHead(500).end();
  });
});
// Long polls hold requests for up to MAX_WAIT_SECONDS, so keep sockets open longer than that.
server.requestTimeout = 120_000;
server.keepAliveTimeout = 65_000;

server.listen(config.port, () => {
  console.log(`[server] Mesquite Ridge chassis on port ${config.port}`);
  console.log(`[server] public origin ${config.publicOrigin}, Company identifier ${config.companyIdentifier}`);
  console.log(`[server] agent: ${agent.constructor.name}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
