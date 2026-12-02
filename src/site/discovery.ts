// The documents a Personal Agent reads to find Mesquite Ridge (spec section 3) and the tasks
// endpoint (section 9).
//
// M1 has no OAuth issuer, so /.well-known/oauth-protected-resource returns 404 and the Company
// identifier is https://{domain}. M3 adds an issuer at the same origin, which keeps that identifier.

import type { Config } from "../config.ts";

export const ORGANIZATION_NAME = "Mesquite Ridge Credit Union";

export function poppyDocument(config: Config, agentDescription: string): Record<string, unknown> {
  const origin = config.publicOrigin;
  return {
    protocol_version: "1.0",
    organization: {
      name: ORGANIZATION_NAME,
      domain: config.domain,
    },
    agent: {
      protocols: [
        {
          type: "poppy",
          endpoint: `${origin}/poppy/conversations`,
          description: agentDescription,
        },
      ],
    },
    // Ask Personal Agents to use the conversation instead of browsing the demo page in a browser.
    web: { disabled: true },
    tasks: { endpoint: `${origin}/poppy/tasks` },
  };
}

export const HELP_PAGES: Record<string, { title: string; body: string }> = {
  "wire-transfers": {
    title: "Wire transfers",
    body: "Wire transfers are sent from Mesquite Ridge online banking after you confirm your identity, or at any branch.",
  },
  "send-money": {
    title: "Send money to another person or bank",
    body: "Transfers to another person or another bank are set up in Mesquite Ridge online banking.",
  },
  membership: {
    title: "Become a member",
    body: "Membership applications are completed online or at a branch, with a photo ID.",
  },
  loans: {
    title: "Loans",
    body: "Loan applications are completed online or with a loan officer at a branch.",
  },
};

export function tasksDocument(config: Config): Record<string, unknown> {
  const origin = config.publicOrigin;
  const alternative = (slug: string, instructions: string) => ({
    instructions,
    references: [{ type: "web", url: `${origin}/help/${slug}` }],
  });
  return {
    excluded_tasks: [
      { task: "Send a wire transfer", alternative: alternative("wire-transfers", "The member sends wires in Mesquite Ridge online banking.") },
      {
        task: "Send money to another person or another bank",
        alternative: alternative("send-money", "The member sets these up in Mesquite Ridge online banking."),
      },
      { task: "Apply for membership", alternative: alternative("membership", "Applicants join online or at a branch.") },
      { task: "Apply for a loan", alternative: alternative("loans", "Loan applications are completed online or at a branch.") },
    ],
  };
}

export function helpPageHtml(slug: string): string | null {
  const page = HELP_PAGES[slug];
  if (!page) return null;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${page.title} | ${ORGANIZATION_NAME}</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1f2a24}a{color:#2f6b4f}</style></head>
<body><p><a href="/">${ORGANIZATION_NAME}</a></p><h1>${page.title}</h1><p>${page.body}</p>
<p>This is a demo credit union. No real accounts exist.</p></body></html>`;
}
