# Architecture

Zach gives an instruction to his Muse personal agent. Muse talks to Mesquite Ridge Credit Union through the Personal Agent Protocol (PAP, also called Poppy).

This service is the credit union's side. It passes each conversation to a team of GVAs on the credit union's Glia site. The GVAs call tools that reach a mock core banking API.

## What runs where

```
Zach -> Muse (personal agent)
          | 1. reads /.well-known/poppy.json (and OAuth metadata from M3)
          | 2. Direct Sign-In: Zach's browser opens /oauth/authorize (M3)
          | 3. Conversation API calls, each with a Poppy-Session JWT
          v
mesquite-ridge-cu.onrender.com   (one Node service, this repo)
  site     CU website, poppy.json, tasks, help pages
  auth     OAuth issuer: authorize, consent, token, revoke
  poppy    Session checks, conversation API, event log, long poll
  bridge   maps a PAP conversation to a Glia engagement
  core     mock core banking API, session bindings, operations
  console  trace view for building and demos
          | Glia engagement API, acting as a visitor. Glia webhooks come back to /glia/webhooks
          v
Glia site (the demo page's site)
  Member Services GVA --transfer--> Accounts | New Accounts | Card Services GVAs
          | workflows call tools
          v
GIG custom configurations -> Glia Function "mesquite-core" -> HTTPS + API key -> core (/core/v1)
```

GIG is the Glia Integrations Gateway. It exposes a tool endpoint and forwards each call to a Glia Function.

## Modules and status

| Module | Job | Status |
|---|---|---|
| site | Home page, `poppy.json`, tasks endpoint, help pages | Built (M1) |
| poppy | Session JWT checks, conversations, event log, request ID de-duplication | Built (M1) |
| agents/echo | Test agent that repeats the message. Stands in for the GVAs until the bridge exists | Built (M1) |
| console | `/console`: recent requests and conversations | Built (M1), basic |
| bridge | One Glia visitor and engagement per PAP conversation, signed out | Built (M2), not yet run live |
| auth | OAuth issuer and consent | Planned (M3) |
| core | Accounts, transfers, account opening, disputes, operations | Planned (M4) |

## One turn, step by step

1. Muse posts a message. `poppy` checks the Session JWT and any access token, stores the request ID and answers `202`.
2. `bridge` sends the text as a visitor chat message on the Glia engagement.
3. The GVA picks a workflow. Its tool calls GIG, which calls the Glia Function. The Function calls `core` with the engagement ID.
4. `core` finds the session binding for that engagement: member, scopes, `client_id` and PAP User ID. It checks the scope, then returns data, an approval request, or "sign-in required".
5. `bridge` gets the GVA reply from a Glia webhook, or from the transcript when the webhook is late, and adds a PAP `message` event. It attaches any operation `core` made in this turn. When `core` said "sign-in required", `poppy` also adds an `authorization` event.

## How the bridge maps PAP to Glia

The bridge uses Glia's older engagement API. Spike S2 showed on 2026-12-04 that production refuses the Interactions API state socket. Spike S2b passed on this route the same day. [spike-results.md](spike-results.md) has both runs.

Each PAP conversation gets one Glia visitor and one engagement. The `glia_links` table holds the link.

| PAP side | Bridge does | Glia side |
|---|---|---|
| Start a conversation with a message | Makes a visitor and opens a queue ticket on the GVA queue. It holds the message until the engagement starts | `POST /visitors` with the service token. `POST /queue_tickets` with webhooks to `/glia/webhooks` |
| Start a Direct Conversation with no message | The same, then passes on the GVA's greeting | The same |
| Send a message | Sends the text. The Glia message id comes from the PAP request id, so a retry makes no duplicate | `PUT /engagements/{id}/chat_messages/{uuid}` |
| GVA reply | Adds a PAP `message` event with `as_of_request` | `engagement.chat.message` webhook. While a turn waits, the transcript too |
| `working` | True until the reply has arrived and 3 quiet seconds have passed. A turn with no reply ends after 45 seconds | No Glia call |
| Author | A listed GVA operator becomes `author.type: agent`. Any other operator becomes `human` | Messages mark both as sender `operator`, with the operator id |
| Handoff | Sets `handoff: pending` and sends "I'd like to talk to a person." | The GVA's own transfer, then an `engagement.transfer` webhook |
| Responder becomes `human` | A transfer to an operator that is not on the GVA list | `engagement.transfer` |
| No person available | Handoff goes back to `none` once the GVA answers without a transfer. The GVA's reply explains | No Glia call |
| Handoff cancel | Sets `handoff: none`. A transfer that already happened stays | No Glia call |
| Close | Ends the engagement, or cancels the ticket when no one took it yet | `PATCH /engagements/{id}` with `end`. `DELETE /queue_tickets/{id}` |
| Glia ends the engagement | Closes the PAP conversation | `engagement.end` |
| No one takes the chat | Says so in a message, then closes | `engagement.request.failure` |

Decisions made with Zach on 2026-12-04:
1. The bridge drops the GVA's greeting when a conversation starts with a message. Otherwise Muse gets two replies to one question. A Direct Conversation that opens with no message passes the greeting on.
   - The bridge waits up to 8 seconds for the greeting before it sends the first message. In the first live run, it sent right after the start, and the GVA posted its greeting in the same second. The greeting reached Muse, and the turn ended before the answer came.
2. When Glia ends the engagement, the PAP conversation closes. The GVA has lost the chat history by then, so carrying on in the same conversation would mislead Muse.
3. The demo GVA has no known transfer to a staffed human queue. So the M2 handoff check is that the GVA explains. A real handoff waits until a human queue exists.
4. `GLIA_GVA_OPERATOR_IDS` lists the GVA operators. Glia marks GVA and person messages alike as `operator`, and Glia's operator record has no GVA field. S2b saw one GVA on the queue.
5. The Glia settings go on Render from M2: site id, service credential, GVA queue id and GVA operator ids.

Why the bridge uses webhooks and the transcript together:
- Glia's webhook docs give no retry rule. While a turn waits, the bridge also reads the transcript every 2 seconds, so a late or lost webhook costs a little time, not the reply.
- A webhook and the transcript carry the same Glia message id (seen in S2b). The bridge records each id and adds each message once.
- A message that arrives outside a turn, such as a person joining late, depends on webhooks alone.
- A lost `engagement.start` has no fallback in M2, because it is the only place Glia gives the engagement id. The turn ends after 60 seconds with an apology, and the conversation closes. Glia's engagement search could find the engagement, but the service credential would need `engagements:read` too.

Tokens:
- The service token lasts 1 hour. The bridge reuses it until 5 minutes before it ends.
- The visitor token lasts 24 hours. When Glia refuses it, the bridge renews it once with the visitor secret, which it stores with the link.

## Identity in tool calls

A GVA tool cannot see who the PAP user is. So the bridge writes a session binding when it starts the engagement. The binding holds these fields:
- engagement ID, interaction ID and conversation ID
- member ID, empty while signed out
- `client_id`, PAP User ID and scopes

`core` reads the binding on each tool call. Spike S3 checks that the engagement ID a tool sees is the engagement the bridge started.

## Rules core enforces on every tool call

1. Find the binding for the engagement. With no binding or no member, answer `authorization_required` with the scope needed.
2. Check the tool's scope against the binding.
3. A `prepare_*` call checks the request and creates an operation. It never moves money.
4. An `execute_*` call runs only when the operation is approved, not expired, not yet performed and belongs to this binding. It runs at most once.

The GVA is a language model, so checks it could skip are not checks. That is why they live in `core`.

## Approvals

PAP's Operations extension (version 3) carries the approval. The GVA's reply carries the operation and its terms. Muse shows them to Zach and sends back an approval.

`poppy` then runs three checks:
1. This session may approve the operation.
2. The operation is not performed yet.
3. The revision matches and has not expired.

Only `approver: user` counts. The word "approved" in a message text approves nothing.

## Limits of the free host

- Render's free plan stops a service after 15 minutes with no traffic. An uptime monitor keeps it running.
- Local files are lost on every deploy and stop, so the SQLite store resets. Muse then has to sign in again.
- PAP asks for 30 days of event history. This host cannot keep it. A hosted database fixes that if it blocks demos.
