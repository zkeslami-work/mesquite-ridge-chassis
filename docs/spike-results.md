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

The plan listed several Glia calls as unverified. Glia's Interactions API docs answer most of them.

These answers come from documents, not from a live run. The spikes still have to confirm them.

| Question | Answer | Source |
|---|---|---|
| How does a server become a visitor? | `POST /sites/tokens` with a site API key gives a site `access_token`. `POST /visitors` with that token gives the visitor `id` and `access_token` | Interactions API guide |
| How does a chat start? | `POST /api/v2/interactions/inbound` with `site_id`, `criteria.queue_id`, chat medium and `capabilities.one_way_media_change_request: true`. It answers `202` with the interaction id | Inbound endpoint docs |
| Does `Idempotency-Key` stop a second interaction? | No. It is only logged. The bridge must de-duplicate retries itself | same page |
| How does the visitor follow the interaction? | The state socket. A single-use ticket from `POST /api/v2/interactions/state/auth-tickets` opens it, and it lasts 120 seconds. The client joins the `interactions` topic | State socket docs |
| Is there a trap on the state socket? | Yes. The client must never send a message on that channel. One message closes every state socket of that visitor | same page |
| Where do chat messages flow? | The web chat connector socket. A ticket from `POST /api/v2/connections/web-chats/auth-tickets` opens it. The client joins `room:<room_id>` | Web chat socket docs |
| Does a new connection get the earlier messages? | Yes. Right after a join, the server pushes `interaction_entries` with the stored entries. Live entries arrive as `interaction_entry`, at least once, so the client drops repeated ids | same page |
| How does the visitor send a message? | `POST /api/v2/interactions/{interaction_id}/rooms/{room_id}/entries` with `{"entry_type": "chat_message", "content": "..."}`. This endpoint has no docs yet. The body comes from Glia's reference client | Glia's reference client |
| Is the web chat connector on for this account? | The visitor feature flag call answers it: `GET /api/v2/feature-flags?flag=connectors-web-chat` | S2.3 checks it |
| How does the bridge tell a GVA reply from a person's reply? | Room entries mark both as `sender.kind: user`. The state socket marks a GVA participant as `kind: iva`. The bridge matches `sender.user.id` to the participant | Web chat socket docs, and the interaction state docs |
| Is there a "GVA is typing" signal? | The room socket has `typing` events. Whether a GVA sends them is not documented | Web chat socket docs |
| How does the visitor end its part? | `POST /api/v2/interactions/{interaction_id}/participants/{own_participant_id}/actions` with `{"type": "leave"}` | Participant actions docs |
| Can the visitor side ask for a person? | No. `transfer_to_queue` is for a person or a GVA only. The plan's handoff stays: the bridge sends a message asking for a person, and the GVA transfers | same page |
| Can a GVA transfer to another queue? | The API allows `transfer_to_queue` for an IVA participant. S4 checks that a GVA workflow does it | same page |
| What rate limits apply per visitor? | Inbound: 10 per 60 seconds. Socket tickets: 10 per 60 seconds per address. Entries and other chat calls: 5 per second | the pages above |

## Before you start

| Spike | You need |
|---|---|
| S1 | The Render service running (README setup steps 1 to 5) and Muse |
| S2 | A service credential API key, the site ID, and the ID of a queue staffed by a GVA |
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

1. Fill `GLIA_SITE_ID`, `GLIA_SERVICE_KEY_ID`, `GLIA_SERVICE_KEY_SECRET` and `GLIA_GVA_QUEUE_ID` in `.env`. The key comes from a service credential in Admin Console, Access Management, Service Credentials. Its secret starts with `glu_`. Give the credential a policy with the Integrate Mobile SDKs permission group, which grants `visitors:create`. Glia replaced site API keys with service credentials, and site keys stop working after 2026-12-31. The queue can be the one the demo page's GVA staffs. A chat changes no settings, but it shows in that queue's reporting.
2. Run:
   ```bash
   npm run spike:s2 -- --text "What are your branch hours?" --text "What is your savings rate?"
   ```
3. Read the PASS and FAIL lines. The run stops at the first failure. The summary goes to `data/spike/s2-<time>.json`.

The first run makes a visitor. Glia keeps each visitor for good, so later runs reuse it. Pass `--new-visitor` only when needed.

| Check | Question | Result | Evidence |
|---|---|---|---|
| S2.1 | A service credential key gives a bearer token | Pass, 2026-12-04 | `POST /operator_authentication/tokens` answered 200 |
| S2.2 | `POST /visitors` gives a visitor id and token | Pass, 2026-12-04 | 200, with `site_id` in the body. It answered 403 until the credential had a policy granting `visitors:create` |
| S2.3 | `connectors-web-chat` is on for the account | Pass, 2026-12-04 | The flag value is `true` |
| S2.4 | The state socket opens and the join succeeds | Fail, 2026-12-04 | The socket opens, but every join answers `{"reason":"unavailable"}`, over five connects in 15 seconds with a new ticket each time. Glia's state socket docs say `unavailable` means the server cannot serve state yet, and to retry. It did not clear, so production does not serve this socket today. S2.5 onward did not run |
| S2.5 | Inbound answers `202` with an interaction id | | |
| S2.6 | The visitor gets a chat connection in a room | | |
| S2.7 | The room socket join succeeds | | |
| S2.8 | Entries accepts a chat message | | |
| S2.9 | The GVA replies. Time to the first reply | | |
| S2.10 | GVA entries match a participant of `kind: iva` | | |
| S2.11 | Does the GVA send typing events? | | |
| S2.12 | A new connection replays every message | | |
| S2.13 | `leave` ends the visitor's part | | |

## S2b: the same chat through Glia's older engagement API

S2 stopped at S2.4, because production refuses the state socket. S2b tries the older route from Glia's API reference: a queue ticket puts the visitor in the GVA queue, then chat messages go to the engagement. The chat message and transcript calls are deprecated and work until 2028-01-01.

S2b needs `GLIA_WEBHOOK_SECRET` with the same value in `.env` and on Render, and `CONSOLE_TOKEN` in `.env` copied from Render. The queue ticket registers webhooks to the service's `/glia/webhooks`, and the script reads them back from `/dev/glia-events`. Each run makes a new visitor.

```bash
npm run spike:s2b -- --text "How do I download the Card Suite Lite App"
```

| Check | Question | Result | Evidence |
|---|---|---|---|
| S2b.0 | The service accepts the webhook secret, and the script can read stored events | Pass, 2026-12-04 | `POST /glia/webhooks` with an empty body answered 400, so the secret matched. `/dev/glia-events` answered 200 |
| S2b.1 | A service credential key gives a bearer token | Pass, 2026-12-04 | 200 |
| S2b.2 | `POST /visitors` gives a visitor | Pass, 2026-12-04 | 200 |
| S2b.3 | `POST /queue_tickets` puts the visitor in the GVA queue | Pass, 2026-12-04 | 201, state `enqueued`. The ticket's `visitor_authentication` holds `Bearer ` with no token, which Glia refuses. The visitor token works for later calls |
| S2b.4 | `engagement.start` brings the engagement id | Pass, 2026-12-04 | The webhook arrived 5.1 seconds after the ticket, while the ticket went `enqueued`, `request_sent`, `finished`. The ticket itself never reports the engagement id. The first two runs had no webhooks and stopped here for that reason |
| S2b.5 | `PUT chat_messages` accepts the visitor message | Pass, 2026-12-04 | 200, status `sent`, target `operator` |
| S2b.6 | The GVA replies, read from the transcript | Pass, 2026-12-04 | The transcript already held the GVA's greeting. The answer came 4.5 seconds after the message. It is quoted below |
| S2b.7 | How a GVA message is marked | Pass, with a gap | In the transcript and in the `engagement.chat.message` webhooks, a GVA message has sender type `operator`, with the GVA's operator id and name. We have not seen a person's message yet. If it also says `operator`, the bridge has to tell them apart by operator id, taken from `engagement.start` and `engagement.transfer`. The handoff test checks this |
| S2b.8 | `PATCH /engagements/{id}` with `action: end` ends it | Pass, 2026-12-04 | 200 |
| S2b.9 | `engagement.end` arrives | Pass, 2026-12-04 | `end_reason` is `visitor_hung_up` |

The visitor asked "How do I download the Card Suite Lite App". The GVA answered:

> To download the Card Suite Lite App, follow these steps: 1. Open the Apple App Store on your iPhone or the Google Play Store on your Android device. 2. Search for "Card Suite Lite" in the store's search bar. 3. Select the Card Suite Lite app from the search results. 4. Tap the "GET" button on the app's listing page to initiate the download. 5. Follow the on-screen instructions to complete the installation.

The steps match the expected answer. The wording differs a little, which is normal for a GVA.

Go: the bridge can use this route. A queue ticket starts the chat. Webhooks bring the engagement id and each message. `PUT chat_messages` sends the visitor's text, and the transcript is the fallback when a webhook is late or lost. `PATCH` with `end` closes it.

Two test engagements from the first runs may still be open with the GVA, because the script never learned their ids. They end on the GVA's own timeout, or from Glia Hub. Later runs end their own engagement (S2b.9).

## S3: which conversation a tool serves

1. Fill `GLIA_OPERATOR_KEY_ID` and `GLIA_OPERATOR_KEY_SECRET` in `.env`. Then deploy the `whoami` Function and its GIG endpoint:
   ```bash
   npm run spike:s3-deploy
   ```
   It ends by calling the endpoint once with no chat, so `engagement_id` should be empty. The ids go to `data/spike/whoami.env`.
2. In Glia Hub, open the test GVA's workflows. Add a tool that calls the GIG endpoint `ext/mesquite/spike/whoami` (POST). Add a workflow that calls it when the visitor says "whoami".
3. Start a chat on that GVA's queue and trigger the tool:
   ```bash
   npm run spike:s2b -- --queue <test GVA queue id> --text "whoami"
   ```
4. Read the Function's logs. Get an operator token, then load the ids and call the logs endpoint:
   ```bash
   npm run spike -- call POST /operator_authentication/tokens --header "accept: application/vnd.salemove.v1+json" --body '{"api_key_id":"${GLIA_OPERATOR_KEY_ID}","api_key_secret":"${GLIA_OPERATOR_KEY_SECRET}"}' --save operator_token=token
   ```
   ```bash
   set -a && source data/spike/whoami.env && set +a && npm run spike -- call GET '/functions/${FUNCTION_ID}/logs' --auth operator_token
   ```
5. Compare `_request_metadata` in the log with `engagement_id` and `visitor_id` in the S2b summary.

Go: some field in `_request_metadata` maps to the engagement the bridge started. No-go: discuss the fallbacks with Zach, which are correlating by visitor ID or setting up Direct ID.

| Question | Result | Evidence |
|---|---|---|
| Did GIG accept a configuration with no external configuration? | | |
| Keys in `_request_metadata` | | |
| Does `engagement_id` equal the engagement S2b started? If not, what matches? | | |
| What does `bank_auth` look like for an unauthenticated visitor? | | |

## S4: front desk GVA to specialist GVA

1. In Glia Hub, make two new test queues and two test GVAs. The front desk GVA gets a workflow step that transfers to the specialist queue when the visitor mentions a card charge. The specialist GVA staffs the specialist queue.
2. Run a chat on the front desk queue:
   ```bash
   npm run spike:s2b -- --queue <front desk queue id> --text "I need help with a charge on my card" --text "It was 45 dollars at Corner Market" --listen 90
   ```
3. Read the engagement's webhooks at `/dev/glia-events?engagement_id=<id>`, or in the console. A transfer shows as `engagement.transfer`, with the specialist GVA's operator id in `current_sub_engagement`.

Go: the specialist GVA answers in the same engagement. No-go: the plan's fallback is that the bridge picks the specialist queue from the first message. That changes decision 4, so it goes to Zach first.

| Question | Result | Evidence |
|---|---|---|
| Did the front desk GVA transfer? | | |
| Same engagement id after the transfer? | | |
| Did the operator id change to the specialist GVA's? | | |
| Did the specialist see the earlier messages? | | |
| What did the visitor see during the transfer? | | |

## Results

| Spike | Run on | Result | Decision |
|---|---|---|---|
| S1 | not run | | |
| S2 | 2026-12-04 | Fail at S2.4 | Production refuses the state socket. Use the S2b route |
| S2b | 2026-12-04 | Pass, 12 of 12 checks | The bridge uses a queue ticket, webhooks, chat messages and the transcript |
| S3 | not run | | |
| S4 | not run | | |
