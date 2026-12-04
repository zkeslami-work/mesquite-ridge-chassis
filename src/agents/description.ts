// A personal agent reads this to decide whether a conversation can help (PAP 8.1). It names what
// the GVAs answer, so Muse calls the endpoint instead of reading the website. The echo agent uses
// it too, so spike S1 sees the same text Muse will see once the bridge runs.
export const AGENT_DESCRIPTION =
  "Member service agent for Mesquite Ridge Credit Union, a demo credit union. Ask it about the Card Suite Lite app, accounts, cards, rates and branch services.";
