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
  bridge   maps a PAP conversation to a Glia interaction
  core     mock core banking API, session bindings, operations
  console  trace view for building and demos
          | Glia Interactions API and sockets, acting as a visitor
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
| bridge | One Glia interaction per PAP conversation | Planned (M2) |
| auth | OAuth issuer and consent | Planned (M3) |
| core | Accounts, transfers, account opening, disputes, operations | Planned (M4) |

## One turn, step by step

1. Muse posts a message. `poppy` checks the Session JWT and any access token, stores the request ID and answers `202`.
2. `bridge` posts the text as a visitor chat entry on the Glia interaction.
3. The GVA picks a workflow. Its tool calls GIG, which calls the Glia Function. The Function calls `core` with the engagement ID.
4. `core` finds the session binding for that engagement: member, scopes, `client_id` and PAP User ID. It checks the scope, then returns data, an approval request, or "sign-in required".
5. `bridge` reads the GVA reply from the room socket and adds a PAP `message` event. It attaches any operation `core` made in this turn. When `core` said "sign-in required", `poppy` also adds an `authorization` event.

## How the bridge maps PAP to Glia

This table uses Glia's own API docs, read on 2026-12-02. [spike-results.md](spike-results.md) lists the sources.

Spike S2 showed on 2026-12-04 that production refuses the state socket, so this route cannot work there today. The bridge will use Glia's older engagement API instead: a queue ticket with webhooks, chat messages, and the transcript (spike S2b). This table gets rewritten once S2b passes.

| PAP side | Bridge does | Glia side |
|---|---|---|
| Start a conversation | Makes a visitor, opens its state socket, starts an interaction on the Member Services queue, writes a session binding | `POST /sites/tokens`, `POST /visitors`, state socket ticket, `POST /api/v2/interactions/inbound` |
| Send a message | De-duplicates the PAP request ID, runs approval checks, posts the text | `POST /api/v2/interactions/{id}/rooms/{room_id}/entries`. Glia's `Idempotency-Key` is only logged, so the bridge's own de-duplication is the guard |
| Read events | Serves its own event log. If nothing is new, it waits on the room socket for up to `wait` seconds | Web chat socket, topic `room:<room_id>`. A join replays stored entries, so a restart loses nothing |
| `working` | True from accepting a message until the GVA reply goes quiet. The exact rule is set after S2 | GVA entries, and `typing` events if S2 shows the GVA sends them |
| Author | GVA entries become `author.type: agent`, a person's become `human` | Entries mark both as `sender.kind: user`. The state socket marks a GVA participant `kind: iva` |
| Handoff | Sets `handoff: pending` and posts a message asking for a person | The GVA transfers to the human queue. The visitor side has no transfer action |
| Responder becomes `human` | When a person joins | A `user` participant connects in state |
| No person available | Handoff goes back to `none`. The GVA explains | The queue has no available person |
| Close | Closes the conversation | Participant action `leave` |

The state socket is fragile in one way. A client message on the `interactions` channel closes every state socket of that visitor, so the bridge only joins and listens.

## Identity in tool calls

A GVA tool cannot see who the PAP user is. So the bridge writes a session binding when it starts the interaction. The binding holds these fields:
- engagement ID, interaction ID and conversation ID
- member ID, empty while signed out
- `client_id`, PAP User ID and scopes

`core` reads the binding on each tool call. Spike S3 checks that the engagement ID a tool sees maps to the interaction the bridge started.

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
