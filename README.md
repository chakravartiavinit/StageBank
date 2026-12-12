# Stagebank

**LocalStack for stablecoin neobanks.** Test pay-ins, payouts, on-ramps and off-ramps on your own machine, driven by your AI agent, without moving real money.

[![CI](https://github.com/chakravartiavinit/StageBank/actions/workflows/ci.yml/badge.svg)](https://github.com/chakravartiavinit/StageBank/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Tell your agent *"Test my INR pay-in flow with Stagebank. Cover the happy path and failures."* The agent reads your API, and Stagebank supplies what the flow needs:

- **Customers whose fields agree**: a pincode that belongs to its city, a ZIP that belongs to its state, an adult date of birth. Plus invalid variants, each with the reason it should fail.
- **KYC IDs with correct check digits**: PAN, Aadhaar, GSTIN, SSN, ITIN, EIN.
- **Bank details that pass real lookups**: real IFSC codes, UPI handles and ABA routing numbers, with synthetic account numbers.
- **Testnet USDC** on Base Sepolia, Ethereum Sepolia and Solana devnet: new wallets, funding from your test wallet, deposit watching.
- **A record of everything**: each session, run, API call and generated value on a local dashboard.

Stagebank runs only on your machine and sends no telemetry.

> **Status: phase 2, early.** Checks, saved flows and CI runs work. Partner webhook packs come next. See the [plan](docs/PLAN.md).

## Quick start

> The npm package and Docker image are published with the first release. Until then, run from source: `git clone`, `npm install`, `npm start`.

```bash
npx stagebank up
```

Or with Docker:

```bash
docker run -d --name stagebank -p 127.0.0.1:4810:4810 -v stagebank-data:/data \
  --add-host=host.docker.internal:host-gateway ghcr.io/chakravartiavinit/stagebank
```

Or with Docker Compose, next to your app: see [`examples/compose`](examples/compose/docker-compose.yml). It runs Stagebank beside the demo app, and a `flows` service runs the saved flows once.

Then connect your agent and open the dashboard at http://localhost:4810.

| Client | How to connect |
|---|---|
| Claude Code | `claude mcp add --transport http stagebank http://localhost:4810/mcp` |
| Cursor, VS Code, Windsurf | Add an HTTP MCP server with URL `http://localhost:4810/mcp` |
| Claude Desktop and other stdio-only clients | Command `npx`, arguments `-y stagebank mcp` |

`stagebank mcp` uses the running server, or starts one in the same process, so the dashboard works in every setup.

The dashboard has four pages:

| Page | Shows |
|---|---|
| Overview | Run totals, recent sessions and live events. Filter events by text or show failures only |
| Runs | Every run with its result, session, duration and summary. Each run has a page with its steps and generated data |
| Data | All generated personas, KYC IDs, bank details and wallets, with the rules and source links each one follows |
| Playground | Run any tool by hand. The call is recorded like any other |

Click an event to see it in the detail pane: the request and response of an API step, the reason a check failed, and the source of each rule.

## Try it on a buggy demo app

[`examples/demo-neobank`](examples/demo-neobank) is a small pay-in API with five planted bugs: a duplicate webhook that credits twice, an unsigned webhook that is accepted, an underpaid pay-in credited in full, a minor onboarded and a bad PAN accepted. Run it next to Stagebank and ask your agent to find them.

## Tools

| Group | Tool | What it does |
|---|---|---|
| Understand | `describe_flow` | Reads an OpenAPI 3 or Swagger 2 spec (path, URL or inline) and proposes the call order, the ids carried between calls and the webhooks. With no spec, returns the building blocks and a test recipe. |
| | `map_fields` | Proposes a generator for each request field, with a confidence and the reason. |
| Generate | `persona` | A customer for IN or US: name, email, phone, date of birth, address, PAN or SSN. |
| | `kyc_ids` | PAN, Aadhaar, GSTIN (IN) or SSN, ITIN, EIN (US). |
| | `bank` | IN bank account (IFSC) or UPI handle; US ACH or wire (ABA routing number). |
| | `cases` | A mixed batch: valid items plus one item for each invalid case. |
| | `validate` | Checks a value against each rule and names the rule that fails. |
| Wallets and money | `wallet_create` | A new testnet wallet. Its key stays in the data folder. |
| | `balance` | USDC and gas balance. |
| | `fund` | Sends testnet USDC from your funding wallet, or `from` a wallet that `wallet_create` made. Returns `status: confirmed`, or `pending` with the tx hash when it is not mined in time: wait on the hash, do not send again. |
| | `faucet` | Gets testnet tokens, or gives the faucet links and steps. |
| | `wait_for_deposit` | Waits until a USDC deposit arrives. Pass `since_balance` to count a deposit that landed before the call. |
| Checks | `race` | Sends 2 to 20 identical copies of one request at the same moment and counts the successes. Catches double spends and duplicate payouts. `expect` is `one_success` or `all_same`. |
| | `assert` | Checks the final state: `value` or a `request` to send, plus checks (`eq`, `gt`, `contains`, `matches`, `length` and more) on dot and bracket paths. Decimal strings and numbers compare exactly. |
| | `ledger_check` | Checks ledger entries with exact math: balanced per currency, no negative accounts, reported balances match, no entry id twice. |
| Record | `name_session`, `start_run`, `record_step`, `finish_run` | Group the test into runs. `record_step` calls your API and stores the request and response, with secret headers masked. |
| | `save_flow` | Saves a run as a flow file in `.stagebank/flows/`, so CI can repeat it with `stagebank run`. |

Every generated value has `test: true`, `expect: "valid"` or `"invalid"`, the `reason` when invalid, and `sources`: the rules it follows, each with a link and the date it was checked. The same `seed` gives the same value.

All tools are also on the REST API at `POST /api/tools/<name>` (send a JSON body with `content-type: application/json`), and in the dashboard playground.

## Run saved flows in CI

After your agent tests a flow, ask it to save the run with `save_flow`. The flow file lists the tool calls in order. Ids and tokens that one step returns become references in later steps, such as `${create_customer.response.body.id}`. Masked headers and query parameters, and credential fields in bodies such as `password` or `client_secret`, become `${env.NAME}`, which CI sets. Check the file before you commit it: a secret in a URL path or an unusual field name is kept as recorded. A signature header that depends on the body, such as a webhook HMAC, cannot be replayed yet: the body changes each run. Webhook signing comes with the webhook tools. Add failure scenarios that override step arguments, and write each one as what a correct app does.

```yaml
flow: onboarding
seed: 1                 # every run sends the same generated data
vars: { base_url: http://localhost:4900 }
steps:
  - id: customer
    tool: persona
    args: { country: IN }
  - id: create_customer
    tool: record_step
    args:
      name: create customer
      request: { method: POST, url: '${vars.base_url}/customers', body: { full_name: '${customer.name.full}', dob: '${customer.dob}' } }
      expect_status: 201
scenarios:
  happy: {}
  under_18:
    steps:
      customer: { args: { invalid: dob_under_18 } }
      create_customer: { args: { expect_status: 422 } }
```

Run the flows without an agent:

```bash
npx stagebank run                       # every file in .stagebank/flows
npx stagebank run --scenario happy      # one scenario
npx stagebank run --seed 7 --json       # other data, machine-readable report
npx stagebank run --var base_url=http://app:3000   # point the flow at another host
```

It exits with 1 when a scenario fails, and with 2 when a flow file or an argument is invalid or no flow file is found. A scenario that skips every step fails. Each scenario is also a run on the dashboard when you use the same data folder, and env values a step uses are masked there.

A GitHub Actions job:

```yaml
jobs:
  stagebank:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npm start &                # your app
      - run: npx wait-on http://localhost:3000/health
      - run: npx stagebank run
        env:
          AUTHORIZATION: Bearer ${{ secrets.TEST_API_TOKEN }}
```

## Data you can trust

- **Real where it must be real.** IFSC codes, ABA routing numbers, UPI handles, pincodes and ZIP codes are real, and were checked against public directories: the Razorpay IFSC dataset, the Federal Reserve FedACH and Fedwire directories, and postal code lookups.
- **Synthetic where it must be fake.** Names, account numbers and ID numbers are generated. Emails use `example.com`, US phone numbers use the reserved 555-01xx range. A generated ID number can still match a real person's by chance, so never use one outside testing.
- **Invalid on purpose, one rule at a time.** Each invalid case breaks one rule and says which.
- **Packs are data.** Rules live in [`packs/`](packs) as JSON with a source per rule, so anyone can check them. Adding bank codes, cities or names to a country is a data-only change; a new country also needs its schema and generator code (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4810` | Port to listen on |
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Interface to bind |
| `STAGEBANK_DATA` | `~/.stagebank` (`/data` in Docker) | Folder for the SQLite database and `keys.json`. When Stagebank creates it, it is owner-only and has a `.gitignore` |
| `STAGEBANK_ALLOWED_HOSTS` | not set | Extra `Host` headers to accept, comma-separated. `localhost` and `127.0.0.1` on the listening port are always accepted. Set it if you map Docker to another host port, for example `localhost:5000` |
| `STAGEBANK_URL` | `http://127.0.0.1:$PORT` | Server that `stagebank mcp` connects to |
| `STAGEBANK_EVM_PRIVATE_KEY` | not set | Funding wallet for `fund` on Base Sepolia and Ethereum Sepolia. Hex, `0x` optional |
| `STAGEBANK_SOLANA_PRIVATE_KEY` | not set | Funding wallet for `fund` on Solana devnet. Base58, or a JSON byte array |
| `STAGEBANK_RPC_BASE_SEPOLIA` | `https://sepolia.base.org` | RPC endpoint |
| `STAGEBANK_RPC_ETHEREUM_SEPOLIA` | `https://ethereum-sepolia-rpc.publicnode.com` | RPC endpoint |
| `STAGEBANK_RPC_SOLANA_DEVNET` | `https://api.devnet.solana.com` | RPC endpoint |
| `STAGEBANK_CIRCLE_API_KEY` | not set | Lets `faucet` request USDC from Circle's faucet API |

To fund wallets, create a throwaway test wallet, get testnet USDC for it at https://faucet.circle.com and gas from a network faucet, and set its key in an `.env` file. `wallet_create` keeps the keys of the wallets it creates in `$STAGEBANK_DATA/keys.json` (mode 0600).

## Safety

- **Testnet only.** Before every read or send, Stagebank checks the RPC's chain id or genesis hash and refuses mainnet.
- **Local only.** It binds to `127.0.0.1`, answers only requests for an allowed host, refuses other web origins and needs JSON for tool calls. This blocks DNS rebinding and cross-site requests from web pages.
- **Secrets stay in the environment.** Keys are never written to the database or shown on the dashboard. Recorded requests and responses mask secret headers, cookies and secret URL parameters.

See [SECURITY.md](SECURITY.md) to report a problem.

## Docs

- [Plan and roadmap](docs/PLAN.md)
- [Money bugs checklist](docs/money-bugs.md): bugs that lose money in stablecoin apps, and how to test each one
- [Contributing](CONTRIBUTING.md): add a country, a rail or a tool

## Development

```bash
npm install
npm run dev        # restarts on change
npm run typecheck
npm test
```

## License

[Apache-2.0](LICENSE)
