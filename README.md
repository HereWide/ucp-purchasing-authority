# Purchasing authority for agentic commerce (UCP): draft specification and reference implementation

> **Experimental.** This is a proposal and a working reference implementation. It is not an approved Universal Commerce Protocol capability. The vendor namespace in the examples (`com.example.purchasing_authority`) is a placeholder.

An AI agent may be technically able to complete a checkout without having authority to commit its organisation's money. When several agents share one budget, each can pass a spend policy on its own, and together they overspend (ucp discussion #563).

This repository contains:

- **[SPEC.md](SPEC.md):**
  - a reservation-backed **authority receipt**, verified **live** by the supplier before any irreversible step;
  - concurrency-safe shared budgets;
  - idempotency, revocation and explicit reconciliation of ambiguous outcomes;
  - an experimental binding to UCP checkout (`requires_escalation` when authority is missing).
- **[schemas/](schemas/):** JSON Schema (draft 2020-12) for the terms, the receipt claims, live verification and refusals, and the checkout extension.
- **[src/](src/):** a small reference implementation in TypeScript on PostgreSQL (about 300 lines, no framework).
- **[test/](test/):** reproducible tests for every claim in the specification. Each run writes measured results to `results/latest.json`.

## Reproduce in one command

```sh
npm ci            # exact versions from package-lock.json (or: npm install)
npm test
```

You need Node.js 23.6 or later; TypeScript runs natively. The tests start a throwaway PostgreSQL from the `@embedded-postgres` binaries, with no Docker needed. To use your own PostgreSQL 15+ instead, set `DATABASE_URL` to an empty database. The tests create and drop their own schema.

## What the tests show (measured, not claimed)

See [docs/BENCHMARK.md](docs/BENCHMARK.md) for the method and the full numbers. On one Windows development machine (Node 26, PostgreSQL 18, pool of 20), in three consecutive runs:

| Scenario | Result |
|---|---|
| Two agents asking for £7,000 each against a £10,000 budget, 20 rounds | Exactly one held in every round |
| 100 simultaneous requests of £25 against a £1,000 budget | 40 held, 60 refused, **overspend £0**; p50 91–112 ms, p95 121–152 ms, 405–494 requests/s |
| Ten suppliers racing to verify one receipt | 1 accepted, 9 refused as `replayed` |
| Revocation with a held and a supplier-verified reservation | Next request refused at once (`agent_revoked`); unverified hold released; verified hold marked `uncertain` for a person to reconcile |
| Four expiry workers at once over 30 expired holds | 30 expired, none twice |

Latency is a local indication, not a capacity claim. Correctness (no overspend) does not depend on timing: it is enforced by a row lock and a database CHECK constraint.

## Design in one paragraph

Before completing a checkout, the agent asks its organisation's authority service to **reserve** the amount against a shared budget. The reservation is atomic: `held + committed <= limit` always holds. The service then issues a five-minute Ed25519-signed receipt, bound to:

- the supplier (`aud`);
- the checkout;
- a hash of the material terms (RFC 8785 + SHA-256);
- the amount;
- the reservation.

Immediately before committing, the supplier checks the signature and calls **live verification**. In one transaction, that call confirms the reservation is still held, the terms are unchanged, the requester has not been revoked, and the receipt has not been used, and only then consumes the receipt. A signature alone is never enough. When the outcome is ambiguous, the hold becomes `uncertain`; it is never retried automatically, and a person reconciles it.

## How this relates to UCP and AP2

The draft complements UCP and AP2 rather than replacing them:

- **UCP buyer review** (`requires_escalation` with a `continue_url`) is how the business pauses for approval.
- **Identity linking** says who the buyer is.
- **AP2 mandates** carry the user's intent and the payment instrument.
- **This draft** adds what none of them covers: whether the buying *organisation* authorised this commitment, with a hold that concurrent agents cannot oversubscribe.

The buying organisation, or its procurement system, remains the authority over its own policies.

## Status, contributing and licence

- **Status:** draft 0.1, open for discussion with the UCP B2B Procurement and Local Services communities. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** see [SECURITY.md](SECURITY.md) and §6 of the specification.
- **Licence:** Apache License 2.0, the same as the UCP specification. Contributions to the upstream UCP repositories require Google's CLA. This repository needs none, but it accepts contributions under Apache-2.0 with a Developer Certificate of Origin sign-off.
