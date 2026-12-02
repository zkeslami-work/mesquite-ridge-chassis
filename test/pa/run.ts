// Scripted test Personal Agent. It runs one scenario against a deployed Company, signing with
// the identity the kit validator's keygen wrote to .poppy/.
//
// Usage:
//   npm run pa -- signed-out --origin https://mesquite-ridge-cu.onrender.com [--text "..."]
//
// Scenarios so far: signed-out. The plan adds one per use case in later milestones
// (sign-in, balances, transfer, transfer-declined, text-approval-refused, open-account,
// dispute, dispute-fraud-handoff, cross-member).

import { loadIdentity, randomId, TestPa } from "./client.ts";

interface Args {
  scenario: string;
  origin: string;
  text: string;
  dir: string;
}

function parse(argv: string[]): Args {
  const args: Args = { scenario: "", origin: process.env.PUBLIC_ORIGIN ?? "", text: "What are your branch hours?", dir: ".poppy" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--origin") args.origin = argv[++i] ?? "";
    else if (arg === "--text") args.text = argv[++i] ?? "";
    else if (arg === "--dir") args.dir = argv[++i] ?? "";
    else if (!arg.startsWith("--")) args.scenario = arg;
  }
  if (!args.scenario || !args.origin) {
    console.error("usage: npm run pa -- <scenario> --origin https://<host> [--text \"...\"] [--dir .poppy]");
    process.exit(2);
  }
  args.origin = args.origin.replace(/\/+$/, "");
  return args;
}

function line(event: any): string {
  if (event.type === "message") {
    const who = `${event.message.role}/${event.message.author?.type ?? "?"}`;
    return `message  ${who.padEnd(14)} ${event.message.text ?? ""}`;
  }
  if (event.type === "state") return `state    working=${event.working} handoff=${event.handoff} responder=${event.responder} closed=${event.closed}`;
  return `${event.type.padEnd(8)} ${JSON.stringify(event)}`;
}

async function signedOut(args: Args): Promise<boolean> {
  const host = new URL(args.origin).host;
  const discovery = await fetch(`${args.origin}/.well-known/poppy.json`);
  if (discovery.status !== 200) {
    console.error(`poppy.json returned ${discovery.status}`);
    return false;
  }
  const doc = (await discovery.json()) as any;
  console.log(`poppy.json  organization.domain=${doc.organization?.domain} endpoint=${doc.agent?.protocols?.[0]?.endpoint}`);
  if (doc.organization?.domain !== host) {
    console.error(`organization.domain must be ${host}`);
    return false;
  }

  const identity = await loadIdentity(args.dir);
  // The Company identifier is the origin while there is no issuer (M1). In M3 the issuer is the same origin.
  const companyIdentifier = `${new URL(args.origin).protocol}//${host}`;
  const pa = new TestPa({ identity, origin: args.origin, audience: companyIdentifier, userId: identity.userIds[companyIdentifier] ?? randomId("usr_") });
  console.log(`client_id   ${identity.clientId}`);

  const started = await pa.start(args.text, { wait: 10 });
  if (started.status !== 201) {
    console.error(`start returned ${started.status} ${JSON.stringify(started.body)}`);
    return false;
  }
  const conversationId = started.body.conversation_id as string;
  console.log(`conversation ${conversationId}`);
  const { events } = await pa.readUntilIdle(conversationId);
  for (const event of events) console.log(`  ${line(event)}`);

  const closed = await pa.action(conversationId, "close");
  console.log(`close       ${closed.status}`);
  const replied = events.some((e: any) => e.type === "message" && e.message.role === "company");
  if (!replied) console.error("No company reply arrived.");
  return replied && closed.status === 202;
}

const SCENARIOS: Record<string, (args: Args) => Promise<boolean>> = {
  "signed-out": signedOut,
};

const args = parse(process.argv.slice(2));
const run = SCENARIOS[args.scenario];
if (!run) {
  console.error(`Unknown scenario ${args.scenario}. Known: ${Object.keys(SCENARIOS).join(", ")}`);
  process.exit(2);
}
run(args).then(
  (ok) => {
    console.log(ok ? "PASS" : "FAIL");
    process.exit(ok ? 0 : 1);
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
