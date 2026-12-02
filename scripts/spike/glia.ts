// Raw Glia calls for the M0 spikes, for anything s2-chat.ts does not cover: S3 and S4 checks,
// feature flags, function logs. It prints every response in full and logs it redacted.
//
// Usage:
//   npm run spike -- call <METHOD> <path-or-url> [options]
//     --body <json>          request body. ${ENV}, ${state:name} and ${uuid} are filled in
//     --body-file <file>     request body from a file, filled in the same way
//     --auth <name>          send "Authorization: Bearer <saved name>"
//     --header "k: v"        extra header, repeatable
//     --save <name>=<path>   after a 2xx, save one response field (dot path, e.g. items.0.id)
//     --save-all <prefix>    after a 2xx, save every plain field as <prefix>.<path>
//   npm run spike -- socket <websocket_url> --topic <topic> --param ticket=${state:x} [options]
//     --payload <json>       phx_join payload, default {}
//     --seconds <n>          how long to listen, default 60
//   npm run spike -- state                lists saved names. Values under secret-looking names stay hidden
//   npm run spike -- set <name> <value>
//
// GLIA_API_BASE sets the base for relative paths. It defaults to https://api.glia.com.
// The socket command only joins and listens. It never pushes on a channel: a client message on
// Glia's state socket closes every state socket of that identity.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fill, glia, loadState, PhoenixSocket, pick, print, redact, saveState, type State } from "./lib.ts";

interface Options {
  positional: string[];
  single: Map<string, string>;
  repeated: Map<string, string[]>;
}

const REPEATABLE = new Set(["header", "save", "param"]);

function parseArgs(argv: string[]): Options {
  const options: Options = { positional: [], single: new Map(), repeated: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      options.positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = argv[++i];
    if (value === undefined) throw new Error(`--${name} needs a value`);
    if (REPEATABLE.has(name)) options.repeated.set(name, [...(options.repeated.get(name) ?? []), value]);
    else options.single.set(name, value);
  }
  return options;
}

/** Flattens plain values to dot paths, at most 6 levels deep. */
function flatten(value: unknown, prefix: string, out: State = {}, depth = 0): State {
  if (value === null || value === undefined || depth > 6) return out;
  if (typeof value !== "object") {
    out[prefix] = String(value);
    return out;
  }
  for (const [k, v] of Object.entries(value)) flatten(v, `${prefix}.${k}`, out, depth + 1);
  return out;
}

async function call(options: Options): Promise<number> {
  const [method, target] = options.positional;
  if (!method || !target) throw new Error("call needs <METHOD> <path-or-url>");
  const state = loadState();
  const headers: Record<string, string> = {};
  for (const raw of options.repeated.get("header") ?? []) {
    const at = raw.indexOf(":");
    if (at < 1) throw new Error(`Header must look like "name: value", got ${raw}`);
    headers[raw.slice(0, at).trim().toLowerCase()] = fill(raw.slice(at + 1).trim(), state);
  }
  const auth = options.single.get("auth");
  if (auth && !state[auth]) throw new Error(`No saved value named ${auth}`);
  const rawBody = options.single.get("body") ?? (options.single.has("body-file") ? readFileSync(options.single.get("body-file")!, "utf8") : undefined);
  const body = rawBody === undefined ? undefined : fill(rawBody, state);
  if (body !== undefined) JSON.parse(body);

  const result = await glia(method.toUpperCase(), fill(target, state), { token: auth ? state[auth] : undefined, body, headers });
  print("< headers", redact(result.headers));
  print("< body", redact(result.body));

  const ok = result.status >= 200 && result.status < 300;
  if (!ok) return 1;
  for (const spec of options.repeated.get("save") ?? []) {
    const at = spec.indexOf("=");
    const name = spec.slice(0, at);
    const value = pick(result.body, spec.slice(at + 1));
    if (at < 1 || value === undefined || value === null || typeof value === "object") {
      console.error(`! could not save ${spec}: no plain value at that path`);
      continue;
    }
    state[name] = String(value);
    console.log(`saved ${name} = ${JSON.stringify(redact(String(value), name))}`);
  }
  const prefix = options.single.get("save-all");
  if (prefix) {
    const flat = flatten(result.body, prefix);
    Object.assign(state, flat);
    console.log(`saved ${Object.keys(flat).length} values under ${prefix}. Run "npm run spike -- state" to list them.`);
  }
  saveState(state);
  return 0;
}

async function socket(options: Options): Promise<number> {
  const [target] = options.positional;
  const topic = options.single.get("topic");
  if (!target || !topic) throw new Error("socket needs <websocket_url> and --topic <topic>");
  const state = loadState();
  const params: Record<string, string> = {};
  for (const raw of options.repeated.get("param") ?? []) {
    const at = raw.indexOf("=");
    params[raw.slice(0, at)] = fill(raw.slice(at + 1), state);
  }
  const seconds = Number(options.single.get("seconds") ?? 60);
  const ws = await PhoenixSocket.open("probe", fill(target, state), params);
  ws.on((m) => print(`< ${new Date().toISOString()} ${m.topic} ${m.event}`, redact(m.payload)));
  const joined = await ws.join(topic, JSON.parse(fill(options.single.get("payload") ?? "{}", state)));
  print(`< join ${joined.status}`, redact(joined.response));
  setTimeout(() => ws.close(), seconds * 1000);
  const closed = await ws.closed;
  console.log(`< closed ${closed.code} ${closed.reason}`);
  return joined.status === "ok" ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const options = parseArgs(rest);
  switch (command) {
    case "call":
      return call(options);
    case "socket":
      return socket(options);
    case "state":
      print("saved values", redact(loadState()));
      return 0;
    case "set": {
      const [name, value] = options.positional;
      if (!name || value === undefined) throw new Error("set needs <name> <value>");
      const state = loadState();
      state[name] = fill(value, state);
      saveState(state);
      console.log(`saved ${name}`);
      return 0;
    }
    default:
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n"));
      return command ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`! ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  },
);
