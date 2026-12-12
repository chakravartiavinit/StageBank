# Acme: a demo neobank with planted bugs

Acme is a small INR-to-USDC pay-in API. It has money and compliance bugs on purpose, so you can see Stagebank find them before you point it at your own app.

## Run it

```bash
# Terminal 1: Stagebank
npx stagebank up

# Terminal 2: the demo app (from a clone of this repo, Node 22.18 or later)
node examples/demo-neobank/server.ts
```

The app listens on `http://localhost:4900` and serves its spec at `/openapi.yaml`. It has no dependencies and keeps everything in memory.

If Stagebank runs in Docker, start the container with `--add-host=host.docker.internal:host-gateway`, and start the demo with `HOST=0.0.0.0` so the container can reach it. Stagebank rewrites `localhost` URLs to the host for you. The same applies to your own app: it must listen on an address the container can reach.

## Ask your agent

> Use Stagebank to test the Acme pay-in API at http://localhost:4900. The spec is at http://localhost:4900/openapi.yaml. Cover the happy path, invalid customer data and webhook failures. The partner signs webhooks with HMAC-SHA256 of the raw body in X-Partner-Signature, secret `whsec_demo_only`. Record each scenario as a run and tell me which bugs you found.

Then open http://localhost:4810 and watch the runs appear.

## Run the saved flow

[`.stagebank/flows/acme-payin.yaml`](.stagebank/flows/acme-payin.yaml) is a flow file like the ones `save_flow` writes. Run it without an agent:

```bash
npx stagebank run examples/demo-neobank/.stagebank/flows
```

The happy scenario passes. The other three fail, because each one finds a planted bug. In CI the command exits with 1, which fails the job.

## The bugs (spoilers)

<details>
<summary>Show the 5 planted bugs</summary>

| # | Bug | Cost | How Stagebank finds it |
|---|---|---|---|
| 1 | A customer under 18 is onboarded | Compliance | `persona` with `invalid: dob_under_18` |
| 2 | A PAN with a bad format passes KYC (only the length is checked) | Compliance | `kyc_ids` or `persona` with `invalid: pan_bad_format` |
| 3 | A webhook with no signature header is accepted | Security | `record_step` without `X-Partner-Signature` |
| 4 | A retried `payin.completed` credits the customer twice | Money loss | `record_step` the same event twice, then read the balance |
| 5 | An underpaid pay-in is credited in full | Money loss | `record_step` a webhook whose `data.amount` is less than the quote |

Each bug matches an entry in the [money bugs checklist](../../docs/money-bugs.md).

</details>
