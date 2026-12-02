# M0 spikes: runbook and results

M0 decides whether the build goes ahead as planned. It has four spikes:

| Spike | Question |
|---|---|
| S1 | Does Muse find our service and hold a conversation with it? |
| S2 | Can a server chat with a GVA as a visitor through Glia's public API? |
| S3 | Can a GVA tool tell which conversation it serves? |
| S4 | Can a front desk GVA hand a chat to a specialist GVA? |

Each spike stops at its first failure. A failure goes to Zach for discussion before any workaround.

Two words used below:
- **Visitor**: Glia's name for the customer side of a chat. Glia's API docs call it an External.
- **Interaction**: one Glia conversation. It holds participants (the visitor, a GVA, a person) and rooms where chat messages flow.

## What Glia's docs settle before any live run

The internal findings note listed several Glia calls as unverified. Glia's own repositories document most of them.

These answers come from documents, not from a live run. The spikes still have to confirm them.

| Question | Answer | Where it is written |
|---|---|---|
| How does a server become a visitor? | `POST /sites/tokens` with a site API key gives a site `access_token`. `POST /visitors` with that token gives the visitor `id` and `access_token` | interaction-coordinator, `docs/external_api/guide.md` |
| How does a chat start? | `POST /api/v2/interactions/inbound` with `site_id`, `criteria.queue_id`, chat medium and `capabilities.one_way_media_change_request: true`. It answers `202` with the interaction id | interaction-coordinator, `docs/external_api/endpoints/inbound.md` |
| Does `Idempotency-Key` stop a second interaction? | No. It is only logged. The bridge must de-duplicate retries itself | same page |
| How does the visitor follow the interaction? | The state socket. A single-use ticket from `POST /api/v2/interactions/state/auth-tickets` opens it, and it lasts 120 seconds. The client joins the `interactions` topic | interaction-coordinator, `docs/external_api/connecting_to_the_state_socket.md` |
| Is there a trap on the state socket? | Yes. The client must never send a message on that channel. One message closes every state socket of that visitor | same page |
| Where do chat messages flow? | The web chat connector socket. A ticket from `POST /api/v2/connections/web-chats/auth-tickets` opens it. The client joins `room:<room_id>` | web-chat-connector, `docs/websocket-protocol.md` |
| Does a new connection get the earlier messages? | Yes. Right after a join, the server pushes `interaction_entries` with the stored entries. Live entries arrive as `interaction_entry`, at least once, so the client drops repeated ids | same page |
| How does the visitor send a message? | `POST /api/v2/interactions/{interaction_id}/rooms/{room_id}/entries` with `{"entry_type": "chat_message", "content": "..."}`. This endpoint has no docs yet. The body comes from Glia's reference client | interaction-coordinator, `priv/static/externals-api-v0.html` |
| Is the web chat connector live in production US? | Yes, since at least 2026-10-23, but only for accounts with the `connectors-web-chat` flag on | web-chat-connector, `docs/production-readiness.md` |
| How does the bridge tell a GVA reply from a person's reply? | Room entries mark both as `sender.kind: user`. The state socket marks a GVA participant as `kind: iva`. The bridge matches `sender.user.id` to the participant | web-chat-connector socket docs, and interaction-coordinator `docs/external_api/interaction_state.md` |
| Is there a "GVA is typing" signal? | The room socket has `typing` events. Whether a GVA sends them is not documented | web-chat-connector socket docs |
| How does the visitor end its part? | `POST /api/v2/interactions/{interaction_id}/participants/{own_participant_id}/actions` with `{"type": "leave"}` | interaction-coordinator, `docs/external_api/endpoints/participant_actions.md` |
| Can the visitor side ask for a person? | No. `transfer_to_queue` is for a person or a GVA only. The plan's handoff stays: the bridge sends a message asking for a person, and the GVA transfers | same page |
| Can a GVA transfer to another queue? | The API allows `transfer_to_queue` for an IVA participant. S4 checks that a GVA workflow does it | same page |
| What rate limits apply per visitor? | Inbound: 10 per 60 seconds. Socket tickets: 10 per 60 seconds per address. Entries and other chat calls: 5 per second | the pages above |

## Before you start

| Spike | You need |
|---|---|
| S1 | The Render service running (README setup steps 1 to 5) and Muse |
| S2 | A site API key, the site ID, and the ID of a queue staffed by a GVA |
| S3 | S2 passing, an operator API key, and a test GVA whose workflows you can edit |
| S4 | S2 passing, and two test GVAs on two new test queues |

Put the values in `.env` (copy `.env.example`). The spike scripts read it. They never print a secret, and their logs in `data/spike/` hide secret fields.

The Glia Hub menu paths for API keys and queue IDs are not confirmed here. The Glia docs connector was signed out on 2026-12-02.

## S1: Muse discovery

1. Check the service with the PAP validator. It must pass `foundation` and `interfaces`:
   ```bash
   npm run validate -- check https://mesquite-ridge-cu.onrender.com --milestone interfaces
   ```
2. In Muse, say: "Using Mesquite Ridge Credit Union at https://mesquite-ridge-cu.onrender.com, what are your branch hours?" Give the URL. The page has `noindex`, so search will not find it.
3. Open `https://mesquite-ridge-cu.onrender.com/console`. The password is `CONSOLE_TOKEN` from the Render dashboard.
4. Fetch Muse's client metadata. Use the `client_id` the console shows:
   ```bash
   curl -s "<client_id from the console>" | jq .
   ```

Go: Muse starts a conversation and shows the test agent's reply. No-go: Muse refuses the host, or never calls the endpoint.

| Question | Result | Evidence |
|---|---|---|
| Muse's `client_id` (Session JWT `iss`) | | |
| `Poppy-Version` and `Poppy-Extensions` Muse sends | | |
| Muse's user agent | | |
| Did Muse read `/poppy/tasks`? | | |
| Did Muse show the reply? How long did it wait? | | |
| Sign-in methods and extensions in Muse's client metadata | | |

## S2: a server chats with a GVA

1. Fill `GLIA_SITE_ID`, `GLIA_SITE_KEY_ID`, `GLIA_SITE_KEY_SECRET` and `GLIA_GVA_QUEUE_ID` in `.env`. The queue can be the one the demo page's GVA staffs. A chat changes no settings, but it shows in that queue's reporting.
2. Run:
   ```bash
   npm run spike:s2 -- --text "What are your branch hours?" --text "What is your savings rate?"
   ```
3. Read the PASS and FAIL lines. The run stops at the first failure. The summary goes to `data/spike/s2-<time>.json`.

The first run makes a visitor. Glia keeps each visitor for good, so later runs reuse it. Pass `--new-visitor` only when needed.

| Check | Question | Result | Evidence |
|---|---|---|---|
| S2.1 | A site API key gives a site token | | |
| S2.2 | `POST /visitors` gives a visitor id and token | | |
| S2.3 | `connectors-web-chat` is on for the account | | |
| S2.4 | The state socket opens and the join succeeds | | |
| S2.5 | Inbound answers `202` with an interaction id | | |
| S2.6 | The visitor gets a chat connection in a room | | |
| S2.7 | The room socket join succeeds | | |
| S2.8 | Entries accepts a chat message | | |
| S2.9 | The GVA replies. Time to the first reply | | |
| S2.10 | GVA entries match a participant of `kind: iva` | | |
| S2.11 | Does the GVA send typing events? | | |
| S2.12 | A new connection replays every message | | |
| S2.13 | `leave` ends the visitor's part | | |

## S3: which conversation a tool serves

1. Fill `GLIA_OPERATOR_KEY_ID` and `GLIA_OPERATOR_KEY_SECRET` in `.env`. Then deploy the `whoami` Function and its GIG endpoint:
   ```bash
   npm run spike:s3-deploy
   ```
   It ends by calling the endpoint once with no chat, so `engagement_id` should be empty. The ids go to `data/spike/whoami.env`.
2. In Glia Hub, open the test GVA's workflows. Add a tool that calls the GIG endpoint `ext/mesquite/spike/whoami` (POST). Add a workflow that calls it when the visitor says "whoami".
3. Start a chat on that GVA's queue and trigger the tool:
   ```bash
   npm run spike:s2 -- --queue <test GVA queue id> --text "whoami"
   ```
4. Read the Function's logs. Get an operator token, then load the ids and call the logs endpoint:
   ```bash
   npm run spike -- call POST /operator_authentication/tokens --header "accept: application/vnd.salemove.v1+json" --body '{"api_key_id":"${GLIA_OPERATOR_KEY_ID}","api_key_secret":"${GLIA_OPERATOR_KEY_SECRET}"}' --save operator_token=token
   ```
   ```bash
   set -a && source data/spike/whoami.env && set +a && npm run spike -- call GET '/functions/${FUNCTION_ID}/logs' --auth operator_token
   ```
5. Compare `_request_metadata` in the log with `interaction_id` and `visitor_id` in the S2 summary.

Go: some field in `_request_metadata` maps to the interaction the bridge started. No-go: discuss the fallbacks with Zach, which are correlating by visitor ID or setting up Direct ID.

| Question | Result | Evidence |
|---|---|---|
| Did GIG accept a configuration with no external configuration? | | |
| Keys in `_request_metadata` | | |
| Does `engagement_id` equal the interaction id? If not, what matches? | | |
| What does `bank_auth` look like for an unauthenticated visitor? | | |

## S4: front desk GVA to specialist GVA

1. In Glia Hub, make two new test queues and two test GVAs. The front desk GVA gets a workflow step that transfers to the specialist queue when the visitor mentions a card charge. The specialist GVA staffs the specialist queue.
2. Run a chat on the front desk queue:
   ```bash
   npm run spike:s2 -- --queue <front desk queue id> --text "I need help with a charge on my card" --text "It was 45 dollars at Corner Market" --listen 90
   ```
3. Watch the `state` lines. A transfer shows as a queue participant, then a new `iva` participant. The script follows a room change on its own.

Go: the specialist GVA answers in the same interaction. No-go: the plan's fallback is that the bridge picks the specialist queue from the first message. That changes decision 4, so it goes to Zach first.

| Question | Result | Evidence |
|---|---|---|
| Did the front desk GVA transfer? | | |
| Same interaction id after the transfer? | | |
| Did the room change (check S4.1)? | | |
| Did the specialist see the earlier messages? | | |
| What did the visitor see during the transfer? | | |

## Results

| Spike | Run on | Result | Decision |
|---|---|---|---|
| S1 | not run | | |
| S2 | not run | | |
| S3 | not run | | |
| S4 | not run | | |
