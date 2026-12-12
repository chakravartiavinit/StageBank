# Stagebank: plan and scope

Stagebank is LocalStack for stablecoin neobanks. It lets developers test any payment flow on their own machine, driven by their AI agent, without moving real money. This document describes what Stagebank will do, how it is built and the order in which it ships.

## Who it is for

Developers at neobanks and payment platforms built on stablecoins: customers pay in and cash out in local currency, and stablecoins move the money in between. These teams integrate several partners (on-ramps, off-ramps, payout providers, KYC vendors) and spend a lot of time testing flows by hand.

It is not aimed at traditional banks' core-banking teams.

## The problems it solves

1. **Test customer data.** Each country has its own rules for names, addresses, postcodes, phone numbers and ID numbers. Fields must agree with each other (a postcode must belong to its city), and teams also need deliberately invalid data to test rejections.
2. **Bank details.** Account details must pass each country's real validation: IFSC and UPI in India, IBAN in Europe, sort codes in the UK, ABA routing in the US, CLABE in Mexico, PIX keys in Brazil.
3. **Testnet stablecoins.** Getting testnet USDC and USDT onto the right chain, in the right token contract, is slow and manual.
4. **Webhooks.** Testing a webhook handler needs every event type, in the exact format and signature of each partner, plus duplicates, reordering, delays and bad signatures.
5. **No record.** Nobody can see afterwards what was tested, with which data, and what happened.

## How it works

Stagebank does not need to know a team's flow in advance. The team's AI agent reads their APIs (OpenAPI spec or code) and their order, then combines Stagebank's building blocks:

| Building block | What it provides |
|---|---|
| Customer | Personas per country whose fields agree, plus invalid variants with reasons |
| KYC and KYB | National ID numbers with correct formats and check digits (PAN, CPF, CURP, SSN format), company registration numbers |
| Bank details | Valid details per rail, plus invalid variants (bad checksum, unknown branch, wrong length) |
| Devnet wallet | New wallets on EVM testnets, Solana devnet and Tron Nile |
| Testnet funds | USDC and USDT sent from the team's own test wallet; deposit watching |
| Webhooks | Events in each partner's format and signature, full lifecycles, faults on demand |
| Checks | Double-spend races, final-state assertions, ledger invariants |

Example flows and the order they use the building blocks:

| Flow | Order |
|---|---|
| Pay-in (INR to USDC) | Customer, KYC, bank details, devnet wallet, webhooks, checks |
| Payout (USDC to MXN) | Customer, KYC, bank details, testnet funds, webhooks, checks |
| On-ramp | Customer, KYC, devnet wallet, webhooks, checks |
| Off-ramp | Customer, KYC, devnet wallet, testnet funds, bank details, webhooks, checks |
| Card issuing | Customer, KYC, webhooks (authorization simulator), checks |
| Wallet transfer | Devnet wallet, testnet funds, webhooks, checks |

### How the agent runs a test

1. **Discover:** read the OpenAPI spec, routes or code to find the APIs and their order (`describe_flow`).
2. **Map:** match each request field to a generator, such as `full_name` to persona or `pan` to a KYC ID (`map_fields`).
3. **Generate:** create customers, KYC IDs, bank details and wallets for the country (`persona`, `kyc_ids`, `bank`, `wallet_create`).
4. **Execute:** call the team's APIs in order, carrying IDs between steps (`record_step`).
5. **Inject:** send testnet funds, partner webhooks and faults into the system (`fund`, `send_webhook`, `chaos`).
6. **Check:** watch the chain, race duplicate requests and assert the final state (`wait_for_deposit`, `race`, `assert`).
7. **Report:** save the run and a flow file (`finish_run`, `save_flow`).

### Example: an INR pay-in from one sentence

> "Test my INR pay-in flow using Stagebank. Cover the happy path and failures."

The agent finds four APIs, maps their fields, generates an Indian persona, a PAN, a payer UPI handle and a Solana devnet wallet, calls the APIs in order, sends `payin.completed` in the partner's format and then sends it again as a duplicate, and waits for USDC to reach the wallet. It reports that the duplicate webhook credited the wallet twice. The dashboard shows the request, the webhook and the on-chain transaction side by side.

The agent saves what it learned as a flow file, so CI can run every scenario again without an agent:

```yaml
flow: payin-inr-usdc
country: IN
steps:
  - call: POST /customers        # body from persona(IN)
  - call: POST /kyc              # pan from kyc_ids(IN)
  - call: POST /payin-accounts   # payer bank from bank(IN, upi)
  - call: POST /payins           # destination: wallet(solana-devnet)
  - webhook: partner-x/payin.completed
  - expect: wallet_balance(USDC) == quote.amount_out
scenarios:
  happy: {}
  duplicate_webhook: { chaos: { duplicate: 1 } }
  bad_signature:     { chaos: { bad_signature: true } }
  kyc_rejected:      { webhook: partner-x/kyc.rejected }
  underpaid:         { payer_amount: quote.amount_in * 0.9 }
```

## MCP tools

| Group | Tools |
|---|---|
| Understand | `describe_flow`, `map_fields` |
| Generate | `persona`, `kyc_ids`, `bank`, `cases` |
| Wallets and money | `wallet_create`, `fund`, `wait_for_deposit`, `balance` |
| Events | `send_webhook`, `send_sequence`, `chaos` |
| Checks | `race`, `assert`, `ledger_check` |
| Record | `start_run`, `record_step`, `finish_run`, `save_flow` |

Tools stay small and general. The agent decides how to combine them for a given flow.

## Architecture

One local server process serves everything on one port (4810):

| Path | Purpose |
|---|---|
| `/mcp` | MCP over Streamable HTTP, for agents |
| `/api` | REST API with the same functions, for the CLI and dashboard |
| `/events` | Server-sent events that push live updates to the dashboard |
| `/` | Dashboard |

Why a long-running local server rather than a stdio-only MCP server or a hosted service:

- It holds state across agent sessions and runs background jobs (deposit watching, delayed webhooks).
- It serves the dashboard and keeps one database with one writer.
- Test wallet keys and partner secrets never leave the machine, and it can reach apps on localhost.

It ships two ways from the same code: a Docker image and an npm package (`npx stagebank up`). MCP clients that only support stdio use `stagebank mcp`, which forwards to the server.

### Where things live

| Thing | Location |
|---|---|
| Built-in packs (countries, rails, partners, codes) | Inside the package, versioned |
| Team packs and config (`stagebank.config.yaml`, partner webhook YAML, saved flows) | The team's repo, in `.stagebank/`, committed to git |
| Sessions, runs, events, generated data | SQLite file in the data folder (`/data` volume in Docker) |
| Secrets (test wallet keys, webhook secrets, RPC URLs) | Environment file only. Never stored in the database, never shown in the dashboard, masked in logs |

### Safety rules

- Testnet and devnet only. Mainnet chain IDs are refused in the core, not just in the UI.
- Bound to `127.0.0.1` by default, and only requests addressed to an allowed host are answered. Shared or team deployments need an auth token.
- Generated data is synthetic and marked `test: true`. Use reserved test ranges where they exist.
- Every rule carries its source link, so it can be checked instead of trusted.

### Docker networking

Inside a container, `localhost` is the container itself. Webhook URLs pointing at `localhost` are rewritten to `host.docker.internal`, with a visible note. On Linux this needs `--add-host=host.docker.internal:host-gateway`. In Docker Compose, Stagebank runs as a service next to the app and sends webhooks to the app's service name.

## Tracking model

```
Session   one testing session (one per MCP connection; the agent can name it)
 └─ Run    one flow plus one scenario
     └─ Event   each tool call, API call, webhook, chain transaction or check
          ├─ Entities   generated data (persona, PAN, bank account, wallet)
          └─ Sources    rules and pack versions used
```

Every tool call records itself. The agent does not have to remember to log anything.

## Dashboard

| Page | Shows |
|---|---|
| Overview | Active session, recent sessions, pass-rate trend, wallet balances and gas warnings, pack versions |
| Sessions | Timeline of every tool call and event, runs, generated data, money moved, webhooks sent, sources used, report export |
| Runs | Steps with request and response evidence, check results, change since the last run |
| Flows | Saved flow files and scenarios, with a button to run them again |
| Data | Generated customers, KYC IDs, bank details and wallets, and where each was used |
| Money | Wallets, balances, transactions with explorer links, low-gas alerts |
| Webhooks | Delivery log with payload, signature, the app's response and a replay button |
| Sources | Every rule with its link, pack version and last-checked date |
| Playground | Generate, validate, send a webhook or fund a wallet by hand |
| Settings | Networks, RPC endpoints, partner packs, retention, secret status (set or not set only) |

## Bugs it should catch

| Cost | Bug |
|---|---|
| Money loss | Pay-in credited twice on a duplicate webhook |
| Money loss | Two payouts created for one request |
| Money loss | Parallel withdrawals overdraw a balance |
| Money loss | Underpaid pay-in credited in full |
| Money loss | Rounding loses minor units in conversion |
| Security | Webhook with a bad signature accepted |
| Security | Unknown event type crashes the handler |
| Compliance | Invalid KYC ID number accepted |
| Compliance | Sanctions near-match not flagged |
| Customer | Valid foreign name or address rejected |
| Customer | Transfer stuck after out-of-order events |
| Customer | Wrong-chain deposit lost with no recovery path |

## Build order

| Phase | Ships | Done when |
|---|---|---|
| **0. Skeleton** (done) | Server with `/health`, `/mcp`, `/api` and `/events`; `persona` tool for India; SQLite recorder; dashboard with live events; Dockerfile; smoke tests | An agent connects, calls `persona`, and the event appears live on the dashboard, in Docker and from source |
| **1. Agent can run a flow** (done) | `describe_flow`, `map_fields`; personas, KYC IDs and bank details for India and the US; `wallet_create`, `fund`, `wait_for_deposit`; runs | An agent tests a basic pay-in end to end and the session page shows all of it |
| **2. Events and safety** (in progress: checks, saved flows and CI first; partner webhook packs last) | Partner webhook packs with signing and faults; `race` and `assert`; `save_flow` and CI runs; npm publish; Compose example | A saved flow passes in GitHub Actions |
| **3. More countries and codes** | EU, UK, Brazil and Mexico rails; return and decline code lifecycles; banking calendars; currency edge cases; KYB data; sanctions test sets | Each pack shows up on the Sources page with its links |
| **4. Back office and cards** | ISO 20022, NACHA and MT940 files; card authorization simulator; ledger and reconciliation checks; production-copy anonymiser | Card and back-office teams can run flows without custom tooling |

## Out of scope

- Fake ID document images.
- Real bank account verification.
- Mainnet transfers.
- Holding or moving real funds.

## Risks

- **Data accuracy.** A wrong rule loses trust. Every rule needs a source and a test, and packs need a last-checked date.
- **Partner packs fall behind.** Partner formats change. Record real sandbox traffic and compare it with the packs.
- **Scope creep.** Finish one complete flow before going wide.
- **Testnet token supply.** Official faucets are rate-limited, and the public Solana devnet RPC airdrop is closed (use https://faucet.solana.com). Start with funding from the team's own test wallet and a registry of which token contract each partner accepts.

## Open decisions

- First built-in partner webhook pack.
- Order of countries after India and the US.
