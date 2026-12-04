# Mesquite Ridge chassis

This prototype lets Zach give instructions to his Muse personal agent and have them carried out at a fake credit union. Muse talks to Mesquite Ridge Credit Union through the Personal Agent Protocol (PAP, also called Poppy).

This service is the credit union's side. It hands each conversation to GVAs on the credit union's Glia site, and their tools reach a mock core banking API.

```
Zach -> Muse --PAP--> this service --Glia engagement API--> GVAs --tools--> this service's mock core
```

[docs/architecture.md](docs/architecture.md) has the full design. Fake data only.

## Status on 2026-12-04

| Part | State |
|---|---|
| Website, `poppy.json`, tasks endpoint | Built. Tested locally |
| Session JWT checks, conversation API, event log | Built. 48 tests pass, including the bridge. The PAP validator's offline check passes |
| Test agent that repeats your message | Built. It answers when the Glia settings are missing |
| M0 spikes | S2 failed at S2.4: production refuses the Interactions API state socket. S2b passed on Glia's older engagement API. S1, S3 and S4 not run |
| Bridge to Glia (M2) | Built, signed out. Tested against a fake Glia. Not yet run live |
| Sign-in (M3), mock core (M4) | Not built |
| The three use cases (M5 to M7), front desk routing (M8) | Not built |
| Render service, GitHub repo | Live at mesquite-ridge-cu.onrender.com, from the private repo. Glia webhook receiver at `/glia/webhooks` |

Each milestone adds its own setup steps to this file when it lands, so every step here has been run at least once.

## What you need

| Item | Used for | Where to get it |
|---|---|---|
| Node 22.18 or later | Running and testing the service | nodejs.org. Node runs the TypeScript directly, with no build step |
| `jq` | The S3 deploy script | `brew install jq` |
| A private GitHub repo | Render deploys from it | GitHub. Keep it private, because the code calls Glia APIs that are not public |
| A Render account linked to GitHub | The free public host | render.com |
| A free uptime monitor, such as UptimeRobot | Keeping the free service awake | uptimerobot.com |
| Glia Hub admin rights on the demo site | Queues, teams, GVAs, workflows | You have these |
| The site ID | Every Glia call | Glia Hub |
| A service credential API key | The visitor side: spikes S2 and S2b, and the bridge | Admin Console, Access Management, Service Credentials. Give it a policy with the Integrate Mobile SDKs permission group |
| An operator API key | Glia Functions and GIG: spike S3 and M4 | Glia Hub, as an admin |
| Muse, with PAP on | The personal agent | Your Muse account |

The Glia Hub menu paths for keys and IDs are not confirmed here. The Glia docs connector was signed out when this was written.

## Setup

Do these steps in order. Each ends with a check, so a failure shows which step broke.

### 1. Get the code, install, test

On Zach's laptop the code is already in `~/Documents/mesquite-ridge-chassis`. Anyone else clones the private repo from step 3.

```bash
cd ~/Documents/mesquite-ridge-chassis && npm install
```

```bash
npm run typecheck && npm test
```

Then get the PAP kit, which holds the validator:

```bash
git clone https://github.com/personal-agent-protocol/personal-agent-protocol.git .tools/personal-agent-protocol
```

Check: the tests end with `fail 0`.

### 2. Run it locally (optional)

```bash
cp .env.example .env
```

Set `CONSOLE_TOKEN` in `.env` to any password, then start the service:

```bash
npm run dev
```

Check: http://localhost:8787 shows the credit union page, and http://localhost:8787/.well-known/poppy.json shows the discovery document. Muse cannot reach your laptop, so Muse tests need step 4.

### 3. Push to a private GitHub repo (once)

`.env`, `.poppy/`, `data/` and `.tools/` are in `.gitignore`. Never commit them. Check what a commit would include first:

```bash
git status --short
```

Commit, then create the private repo and push:

```bash
git add -A && git commit -m "M1 foundation and M0 spike scripts"
```

```bash
gh repo create mesquite-ridge-chassis --private --source . --push
```

Check: the repo page on GitHub shows it as private.

### 4. Create the Render service

1. In the Render dashboard, choose New, then Blueprint, then pick the repo. Render reads `render.yaml`.
2. Render asks for `TEST_PA_AGENT_JSON` and `TEST_PA_JWKS_JSON`. Leave both blank. Step 6 fills them.
3. Wait for the first deploy to finish.

The service is named `mesquite-ridge-cu`. If that name is taken, Render adds a suffix. The service reads its own URL from Render, so nothing else changes.

The rest of this file writes the host as `<host>`.

Check:

```bash
curl -s https://<host>/healthz
```

```bash
curl -s https://<host>/.well-known/poppy.json | jq .organization
```

The first prints `{"ok":true}`. The second shows `"domain": "<host>"`.

Render generated `CONSOLE_TOKEN`. Find it under the service's Environment tab.

### 5. Keep it awake

Render's free plan stops a service after 15 minutes with no traffic. Add an HTTP monitor in UptimeRobot for `https://<host>/healthz`, every 5 minutes.

The free plan gives 750 instance hours a month. One always-on service fits. A second one does not.

Check: the monitor shows the service as up.

### 6. Make the test personal agent

The validator and the scripted test agent sign requests as a test personal agent. Make its keys:

```bash
npm run validate -- keygen --base-url https://<host>/dev/test-pa
```

This writes `.poppy/`. The private key never leaves your laptop. The service hosts the two public files. Copy each one and paste it into Render's Environment tab:

```bash
jq -c . .poppy/agent.json | pbcopy
```

Paste it as `TEST_PA_AGENT_JSON`.

```bash
jq -c . .poppy/jwks.json | pbcopy
```

Paste it as `TEST_PA_JWKS_JSON`. Save, and Render redeploys.

Check:

```bash
curl -s https://<host>/dev/test-pa/agent.json | jq .client_id
```

It prints `https://<host>/dev/test-pa/agent.json`.

### 7. Check the service

```bash
npm run validate -- check https://<host> --milestone interfaces
```

```bash
npm run pa -- signed-out --origin https://<host>
```

Check: the validator reports no failed checks. The test agent prints the test agent's reply and `PASS`.

### 8. Turn on the Glia bridge

The bridge hands each PAP conversation to the GVA. The service runs it when every Glia setting is present and its origin is https. Otherwise the test agent answers.

1. On the Render service's Environment page, add these values from your `.env`:
   - `GLIA_SITE_ID`
   - `GLIA_SERVICE_KEY_ID` and `GLIA_SERVICE_KEY_SECRET`
   - `GLIA_GVA_QUEUE_ID`
   - `GLIA_GVA_OPERATOR_IDS`, the GVA's operator id. Spike S2b prints it as "The operator that took it".

   `GLIA_WEBHOOK_SECRET` is already there from spike S2b.
2. Click Manual Deploy, then "Deploy latest commit". The deploy log should say `agent: GliaAgent`.
3. Ask the GVA through the test agent:
   ```bash
   npm run pa -- ask --origin https://<host> --text "How do I download the Card Suite Lite App" --expect "App Store"
   ```

Check: the test agent prints the GVA's answer and `PASS`. `--expect` makes it fail when only the greeting or an apology came back. `https://<host>/console?c=<conversation id>` shows the Glia side: the engagement and the webhooks Glia sent.

### 9. Run the M0 spikes

Follow [docs/spike-results.md](docs/spike-results.md). It lists what each spike needs in `.env`, the command to run, and a table for the results.

S2 and S2b are done. Run S3 and S4 next. S1 is step 10.

The spikes decide whether the plan holds. Later milestones add the Glia Function, the GIG tool configurations, the four GVAs and their workflows to this step. Their specs will live in `glia/`.

### 10. Connect Muse

Say to Muse: "Ask Mesquite Ridge Credit Union's agent at https://<host> how to download the Card Suite Lite App."

Give Muse the URL. The page has `noindex`, so search will not find it.

Check: Muse shows the GVA's answer, with the steps for the App Store and Google Play. `https://<host>/console` shows Muse's requests, with its `client_id` and the `Poppy-Version` it sent. Record them in the S1 table.

## The use cases

None of these work yet. They need the bridge, sign-in and the mock core.

Each section shows the target conversation from the plan. When a milestone lands, its section is rewritten from the run that worked.

### Check balances and move money (M5)

1. Say: "What are my balances at Mesquite Ridge?"
2. The first time, Muse opens a Mesquite Ridge sign-in page in your browser. Sign in with the demo member, then approve the scopes on the consent page.
3. Muse shows checking and savings balances.
4. Say: "Move $250 from checking to savings."
5. Muse shows the transfer terms: from, to and amount. Approve them in Muse.
6. Muse shows a confirmation number.

End state: the console shows the operation as proposed, then approved, then performed. Each balance changed once.

### Open an account (M6)

1. Say: "Open a 12-month certificate with $1,000 from my savings."
2. Muse shows the terms: 4.10% APY, 12 months, the early withdrawal penalty, the opening deposit and the funding account. Approve them.
3. Muse shows the new account number.

End state: a new certificate with $1,000, and savings is $1,000 lower.

### Dispute a card charge (M7)

1. Say: "I don't recognize a charge on my debit card last week. Dispute it."
2. Muse lists recent debit card charges. Pick the duplicate charge.
3. Muse shows the dispute terms, with your attestation statement. Approve them.
4. Muse shows a dispute reference.

Variant: "I think my card was stolen." The GVA offers a person, and the conversation hands off to the human queue.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Runs the service locally with `.env`, restarting on changes |
| `npm start` | Runs the service, as Render does |
| `npm test` | Runs the tests |
| `npm run typecheck` | Checks types |
| `npm run validate -- check https://<host> --milestone interfaces` | Runs the PAP validator against a host |
| `npm run pa -- signed-out --origin https://<host>` | Runs the scripted test agent. Any reply passes |
| `npm run pa -- ask --origin https://<host> --text "..." --expect <regex>` | Asks the GVA through the bridge. Fails if the test agent answers, or if no reply matches `--expect` |
| `npm run spike:s2 -- --text "..."` | Spike S2: one chat with a GVA through the Interactions API. Production refuses its state socket |
| `npm run spike:s2b -- --text "..."` | Spike S2b: one chat with a GVA through the older engagement API, with webhooks to the service |
| `npm run spike:s3-deploy` | Spike S3: deploys the `whoami` Function and its GIG endpoint |
| `npm run spike -- call GET /some/path --auth <saved token>` | One raw Glia call, printed and logged with secrets hidden |

## Repo layout

```
src/            the service: config, store, HTTP, PAP session checks, conversations, site, console
src/agents/     the test agent, and the agent description both agents use
src/glia/       the bridge: Glia client, webhook receiver, GliaAgent
test/           tests, plus the scripted test personal agent in test/pa/
scripts/spike/  M0 spike scripts for Glia
glia/function/  Glia Function code
glia/gig/       GIG tool configurations
glia/gva/       GVA instructions, tools and workflows (from M5)
docs/           architecture, spike runbook and results
public/         the credit union web page
render.yaml     the Render Blueprint
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| The validator says `organization.domain` does not match | `PUBLIC_ORIGIN` names another host | On Render, delete `PUBLIC_ORIGIN`. The service then uses Render's own URL |
| `invalid_session` with "Session JWT aud must be ..." | The agent signed for another origin | Use `https://<host>` exactly, with no path or trailing slash |
| `invalid_session` on every test agent call | Render serves no test agent files, or they do not match `.poppy/` | Run the step 6 check. If you run `keygen --force`, update both Render values again |
| `version_unsupported` | `Poppy-Version` is missing or not 1.x | Send `Poppy-Version: 1.0` |
| `invalid_token` | A request sent an `Authorization` header. Sign-in does not exist before M3 | Send no access token |
| The first request is slow | The free service was stopped and is starting | Check the uptime monitor |
| Conversations are gone | A deploy or restart reset the SQLite store | Expected on the free host |
| The console refuses the password | Wrong `CONSOLE_TOKEN` | Copy it from Render's Environment tab. Any username works |
| S2 stops at S2.3 | The `connectors-web-chat` flag is off for the account | GVA chat replies go through the web chat connector, so S2 cannot pass. Discuss with Zach |
| S2 stops at S2.6, last cause `queue_unstaffed` | No GVA staffs the queue, or the queue is closed | Check the queue's team in Glia Hub |
| A socket refuses to open | Its ticket was used or is older than 120 seconds | The scripts fetch a new ticket for each connection. Run again |
| The test agent answers instead of the GVA | A Glia setting is missing on the host, so the service started the test agent | The deploy log says `agent: EchoAgent`. Add the missing setting from step 8 and deploy |
| "Our assistant didn't pick up this chat" | No `engagement.start` webhook arrived within 60 seconds | Check that `GLIA_WEBHOOK_SECRET` is the same on Render and in the S2b run. The console lists the webhooks received |
| "No one at Mesquite Ridge could take this chat" | Glia sent `engagement.request.failure` | The queue is closed or no GVA staffs it. Check the queue's team in Glia Hub. The Render log names the reason |
| A GVA message arrives with `author.type: human` | The GVA's operator id is not in `GLIA_GVA_OPERATOR_IDS` | Add it. The console's Glia side shows `operator_id` |
