# Money bugs checklist

Bugs that lose money, break compliance or strand customers in stablecoin payment apps, and how to test each one with Stagebank. Use it as a review checklist even if you do not use Stagebank.

Status shows what Stagebank can test today. "Phase 2" items need webhook packs, `race` or `assert`, which are on the [roadmap](PLAN.md#build-order).

## Money loss

| # | Bug | How to test | Stagebank |
|---|---|---|---|
| 1 | **Duplicate webhook credits twice.** The partner retries `payin.completed` and the handler credits the wallet again. | Send the same event twice with the same event id. Assert one ledger entry and one on-chain transfer. | Phase 2 (`send_webhook` with `chaos.duplicate`) |
| 2 | **Two payouts for one request.** The client retries after a timeout and the API creates a second payout. | Send the same create-payout request twice in parallel with the same idempotency key. Assert one payout. | Phase 2 (`race`) |
| 3 | **Parallel withdrawals overdraw a balance.** Two withdrawals each pass the balance check before either debits. | Fund a wallet with 10 USDC, send two 8 USDC withdrawals at the same time. Assert one fails. | Phase 2 (`race`) |
| 4 | **Underpaid pay-in credited in full.** The customer sends 90 and is credited 100. | Pay in less than the quote. Assert the credit equals the amount received or the pay-in is held. | Today: `record_step` with the underpaid amount; `assert` in phase 2 |
| 5 | **Rounding loses minor units.** Converting INR (2 decimals) to USDC (6 decimals) and back drops or creates value. | Run amounts such as 0.01, 0.015 and 999999.995 through quote and settle. Assert totals balance to the minor unit. | Today: `record_step`; `ledger_check` in phase 2 |
| 6 | **Deposit to the wrong chain or token is lost.** The customer sends USDC on Base to a Solana deposit flow, or sends a look-alike token. | Fund the deposit address on another network or with another token. Assert the app flags it and offers recovery. | Today: `fund` on another network, `wait_for_deposit` |

## Security

| # | Bug | How to test | Stagebank |
|---|---|---|---|
| 7 | **Webhook with a bad signature accepted.** | Send a correctly shaped event with a wrong or missing signature. Assert 4xx and no state change. | Phase 2 (`chaos.bad_signature`) |
| 8 | **Replayed old webhook accepted.** | Send a valid event with an old timestamp. Assert rejection. | Phase 2 |
| 9 | **Unknown event type crashes the handler.** | Send an event type the app does not know. Assert 2xx (acknowledged and ignored) and no crash. | Phase 2 |

## Compliance

| # | Bug | How to test | Stagebank |
|---|---|---|---|
| 10 | **Invalid KYC ID accepted.** A PAN, Aadhaar or SSN with a bad format or checksum passes onboarding. | Create customers with each invalid case. Assert each is rejected with a clear reason. | Today: `kyc_ids` and `cases` with invalid cases |
| 11 | **Under-18 customer onboarded.** | Create a customer born 17 years ago today. Assert rejection. | Today: `persona` with `dob_under_18` |
| 12 | **Sanctions near-match not flagged.** | Onboard a name that is a near match of a test sanctions entry. Assert review. | Phase 3 (sanctions test sets) |

## Customer experience

| # | Bug | How to test | Stagebank |
|---|---|---|---|
| 13 | **Valid foreign data rejected.** An Indian pincode, a US ZIP+4 or a name with an apostrophe fails validation. | Create customers across cities and name shapes. Assert all valid personas are accepted. | Today: `persona`, `cases` |
| 14 | **Valid bank details rejected.** A real IFSC or ABA routing number fails a local regex. | Add payout accounts from `bank` for each rail. Assert all are accepted, and each invalid case is rejected. | Today: `bank`, `cases` |
| 15 | **Transfer stuck after out-of-order events.** `completed` arrives before `processing`. | Send the lifecycle out of order. Assert the final state is `completed`. | Phase 2 (`send_sequence` with `chaos.reorder`) |

## Add a bug

Open an issue or a pull request with the bug, the money or compliance impact and a test recipe. If you found it in production, describe it without customer data.
