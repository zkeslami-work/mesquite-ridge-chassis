// Fetches Personal Agent client metadata documents (CIMD) and key sets, safely and with a cache.
// Spec 4.1 and 5.3: fetch client_id without following redirects. Section 3: HTTPS only, and never
// connect to loopback, private or link-local addresses unless configured to on purpose.

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type JsonFetcher = (url: string, options?: { fresh?: boolean }) => Promise<unknown>;

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

function isBlockedAddress(address: string): boolean {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return blocked.check(mapped[1], "ipv4");
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  return blocked.check(address, family);
}

export class MetadataError extends Error {}

const MAX_BYTES = 64 * 1024;
const CACHE_MS = 10 * 60 * 1000;

export function createMetadataFetcher(options: { allowInsecureDev: boolean }): JsonFetcher {
  const cache = new Map<string, { value: unknown; expires: number }>();

  return async function fetchJson(url: string, { fresh = false } = {}): Promise<unknown> {
    const cached = cache.get(url);
    if (!fresh && cached && cached.expires > Date.now()) return cached.value;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new MetadataError(`Not a URL: ${url}`);
    }
    if (parsed.protocol !== "https:" && !(options.allowInsecureDev && parsed.protocol === "http:")) {
      throw new MetadataError(`Metadata URL must be HTTPS: ${url}`);
    }
    if (!options.allowInsecureDev) {
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
      if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
        throw new MetadataError(`Metadata host resolves to a private or loopback address: ${parsed.hostname}`);
      }
    }

    const response = await fetch(url, {
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) throw new MetadataError(`Metadata fetch returned HTTP ${response.status}: ${url}`);
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw new MetadataError(`Metadata document too large: ${url}`);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new MetadataError(`Metadata is not JSON: ${url}`);
    }
    cache.set(url, { value, expires: Date.now() + CACHE_MS });
    return value;
  };
}
