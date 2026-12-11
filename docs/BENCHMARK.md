# Measured results

All figures come from `npm test`, which writes `results/latest.json`. Runs 1–3 below are three consecutive runs of the current code on 11 December 2026, kept in `results/`; `latest.json` is run 3.

**Environment:** a Windows 11 development laptop, also running other development services; Node.js 26.8; PostgreSQL 18 (embedded binaries); a client pool of 20 connections; one database. These are local indications, not capacity claims.

## Shared budget under 100 simultaneous requests

Budget £1,000 (100,000 minor units). There are 100 requests of £25 each from 10 agents, all started together.

| Run | Held | Refused (`budget_exhausted`) | Overspend | p50 | p95 | Throughput |
|---|---|---|---|---|---|---|
| 1 | 40 | 60 | £0 | 112 ms | 139 ms | 573 req/s |
| 2 | 40 | 60 | £0 | 114 ms | 134 ms | 469 req/s |
| 3 | 40 | 60 | £0 | 116 ms | 141 ms | 657 req/s |

Throughput is 100 divided by the wall-clock time from the first call to the last result, so it varies widely between runs. Latency is measured from the call to its result. It includes waiting for a pooled connection and for the budget row lock. The lock serialises reservations against **one** budget by design; reservations against different budgets run in parallel.

## Other scenarios (all runs identical)

| Scenario | Result |
|---|---|
| Two agents, £7,000 each, £10,000 budget, 20 rounds | Exactly one held in 20 of 20 rounds |
| 10 concurrent verifications of one receipt | 1 accepted, 9 `replayed` |
| Revocation with one unverified and one supplier-verified hold | Revocation and the next refusal within 4–5 ms; 1 released, 1 `uncertain`; the next reservation is refused `agent_revoked` and the outstanding receipt `receipt_withdrawn` |
| 4 expiry workers, 30 expired holds | 30 expired in total, none twice, budget back to zero |
| Commit above the authorised amount | Refused (`amount_exceeds_authority`); commit below it releases the remainder; repeating the same commit is idempotent |
| Ambiguous outcome | Stays held as `uncertain` through expiry; released or committed only by reconciliation |
| Revocation racing verification, 30 rounds | No deadlock; the 25–27 rounds where verification won ended `uncertain`, the rest `released` |
| Amendment, release and multi-budget expiry racing verification or each other | No deadlock; every outcome consistent |
| An agent reserving against another organisation's budget | Refused `unknown_budget`, the same answer as for a budget that does not exist; nothing held on either budget |

The last row comes from a regression test added on 11 December 2026 after an external review found that `reserve` did not compare the agent's organisation with the budget's. It records an outcome, not a timing; the change adds one column to a row already read under lock, and the figures above were not re-measured.

## How to reproduce

```sh
npm ci
npm test
cat results/latest.json
```

To test against your own PostgreSQL, run `DATABASE_URL=postgres://… npm test`. Set `POOL_SIZE` to vary the client pool.
