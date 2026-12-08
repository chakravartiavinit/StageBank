# Stagebank

**LocalStack for stablecoin neobanks.** Test any payment flow (pay-in, payout, on-ramp, off-ramp, KYC, cards) on your own machine without moving real money.

Point your AI agent at Stagebank's MCP server and tell it what to test. The agent reads your APIs, and Stagebank supplies what the flow needs: realistic customers, KYC data, bank details that pass each country's rules, testnet stablecoins, webhooks in your partner's format and checks on the outcome. Every action is recorded and shown on a local dashboard.

> **Status: phase 0, an early skeleton.** One tool exists today (`persona`, India). See [docs/PLAN.md](docs/PLAN.md) for the full scope and build order.

## Quick start

**Docker**

```bash
docker build -t stagebank .
docker run -d --name stagebank -p 127.0.0.1:4810:4810 -v stagebank-data:/data stagebank
```

**From source** (Node 22.13 or later)

```bash
npm install
npm start
```

Then:

```bash
# Connect Claude Code (any MCP client that supports HTTP works)
claude mcp add --transport http stagebank http://localhost:4810/mcp

# Open the dashboard
open http://localhost:4810
```

Ask your agent: *"Use Stagebank to generate three Indian customers in Pune, plus one that should fail because the pincode doesn't match the city."* Each call appears live on the dashboard under the agent's session.

## What works today

| Piece | Details |
|---|---|
| MCP server | Streamable HTTP at `/mcp`, one session per client connection |
| `persona` tool | Indian customer with matching name, email, phone, DOB, PAN and an address whose pincode belongs to its city. Seeded, so the same seed returns the same person. `invalid` breaks one field on purpose: `dob_under_18`, `pincode_city_mismatch`, `phone_wrong_length`, `pan_bad_format`, `email_no_tld` |
| Recorder | Every session and tool call is stored in SQLite (`$STAGEBANK_DATA/stagebank.db`) |
| Dashboard | Sessions, a live event feed and a persona playground at `/` |
| REST API | `GET /health`, `GET /api/sessions`, `GET /api/events`, `POST /api/persona` |

All generated data is synthetic and marked `test: true`. Emails use `example.com`, which is reserved and never reaches a real inbox.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4810` | Port to listen on |
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Interface to bind |
| `STAGEBANK_DATA` | `./.stagebank` (`/data` in Docker) | Folder for the SQLite database |
| `STAGEBANK_ALLOWED_HOSTS` | `localhost`, `127.0.0.1` on the listening port | Comma-separated `Host` headers to accept. Set this if you map Docker to a different host port, for example `localhost:5000` |

Stagebank answers only requests addressed to an allowed host, which blocks DNS-rebinding attacks from web pages. Keep it bound to `127.0.0.1` unless you add authentication.

## Development

```bash
npm test
```

## License

[Apache-2.0](LICENSE)
