// The M1 stand-in for the GVA team. It proves the PAP plumbing end to end before Glia is wired in,
// and is what spike S1 uses to see whether Muse can find and talk to Mesquite Ridge at all.

import type { CompanyAgent, ConversationApi, PaMessage } from "../poppy/conversations.ts";
import type { ConversationRow } from "../store.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export class EchoAgent implements CompanyAgent {
  // A personal agent reads this to decide whether a conversation can help (PAP 8.1). It names what
  // the GVAs will answer, so Muse calls the endpoint instead of reading the website. Until the bridge
  // lands (M2) it promises more than this echo agent does. That is deliberate, for spike S1.
  readonly description =
    "Member service agent for Mesquite Ridge Credit Union, a demo credit union. Ask it about the Card Suite Lite app, accounts, cards, rates and branch services.";

  private readonly replyDelayMs: number;

  constructor(options: { replyDelayMs?: number } = {}) {
    this.replyDelayMs = options.replyDelayMs ?? 300;
  }

  async handleMessage(api: ConversationApi, conversation: ConversationRow, input: { requestId: string; message: PaMessage }): Promise<void> {
    const { message } = input;
    // A message with only context updates it without saying anything else (8.4). No reply needed.
    if (message.text === undefined && message.data === undefined && message.extensions === undefined) return;
    await delay(this.replyDelayMs);
    const heard = message.text !== undefined ? `I received: "${truncate(message.text)}".` : "I received your structured details.";
    api.companyMessage(conversation.id, {
      author: { type: "agent", name: "Mesquite Ridge test agent" },
      as_of_request: input.requestId,
      text: `${heard} This is the Mesquite Ridge test agent. Balances, transfers, new accounts and card disputes are not connected yet.`,
    });
  }

  async handleHandoff(api: ConversationApi, conversation: ConversationRow, input: { requestId: string }): Promise<void> {
    if (conversation.handoff === "pending" || conversation.responder === "human") return; // Changes nothing (8.9).
    api.setState(conversation.id, { handoff: "pending" });
    await delay(this.replyDelayMs);
    // No live-agent desk behind the echo agent, so no one is available (8.9).
    api.setState(conversation.id, { handoff: "none" });
    api.companyMessage(conversation.id, {
      author: { type: "agent", name: "Mesquite Ridge test agent" },
      as_of_request: input.requestId,
      text: "No one at Mesquite Ridge is available right now, because this test setup has no staff queue. The test agent can keep helping.",
    });
  }

  async handleHandoffCancel(api: ConversationApi, conversation: ConversationRow): Promise<void> {
    if (conversation.handoff === "pending") api.setState(conversation.id, { handoff: "none" });
  }

  async handleDirectOpen(api: ConversationApi, conversation: ConversationRow, input: { requestId: string }): Promise<void> {
    await delay(this.replyDelayMs);
    api.companyMessage(conversation.id, {
      author: { type: "agent", name: "Mesquite Ridge test agent" },
      as_of_request: input.requestId,
      text: "You're now talking with Mesquite Ridge directly. How can we help?",
    });
  }

  async handleClose(): Promise<void> {}
}
