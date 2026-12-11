# Purchasing authority for agentic commerce (UCP): draft specification and reference implementation

> **Experimental.** This is a proposal and a working reference implementation. It is not an approved Universal Commerce Protocol capability. It uses the vendor namespace `com.herewide.shopping.purchasing_authority`, under a domain Herewide controls, as UCP's namespace rule requires; the name does not imply approval.

An AI agent may be technically able to complete a checkout without having authority to commit its organisation's money. When several agents share one budget, each can pass a spend policy on its own, and together they overspend (ucp discussion #563).

This repository contains:

- **[SPEC.md](SPEC.md):**
  - a reservation-backed **authority receipt**, verified **live** by the supplier before any irreversible step;
  - concurrency-safe shared budgets;
  - idempotency, revocation and explicit reconciliation of ambiguous outcomes;
  - an experimental binding to UCP checkout (`requires_escalation` when authority is missing).
- **[schemas/](schemas/):** JSON Schema (draft 2020-12) for the terms, the receipt claims, live verification and refusals, and the checkout extension.
- **[src/](src/):** a small reference implementation in TypeScript on PostgreSQL (about 300 lines, no framework).
- **[test/](test/):** reproducible tests for the behaviour the specification requires of the authority service, including races, replays and invalid state transitions. Each run writes measured results to `results/latest.json`.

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
| 100 simultaneous requests of £25 against a £1,000 budget | 40 held, 60 refused, **overspend £0**; p50 112–116 ms, p95 134–141 ms, 469–657 requests/s |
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

Immediately before committing, the supplier checks the signature and calls **live verification**. In one transaction, that call confirms the reservation is still held, the terms are unchanged, the requester has not been revoked, and the receipt has not been used, and only then consumes the receipt. A signature alone is never enough. The supplier's own commit is a separate step in a separate system, with no distributed transaction. When its outcome is ambiguous, the hold becomes `uncertain`; it is never retried automatically, and a person reconciles it.

## How this relates to UCP and AP2

The draft complements UCP and AP2 rather than replacing them:

- **UCP buyer review** (`requires_escalation` with a `continue_url`) is how the business pauses for approval.
- **Identity linking** says who the buyer is.
- **AP2 mandates** carry the user's intent and the payment instrument.
- **This draft** adds whether the buying *organisation* authorised this commitment, with a hold that concurrent agents cannot oversubscribe, checked live by the supplier. Related proposals (signed authorisation receipts in ucp#417, digest-bound approvals and atomic reservations in discussion #563, purchase records in ucp#1163) are credited in [SPEC.md](SPEC.md) section 2.

The buying organisation, or its procurement system, remains the authority over its own policies.

## Commercial examples

- **Several agents, one budget.** A company runs three purchasing agents (stationery, IT equipment, travel) against one £10,000 monthly budget. Two of them try to commit £7,000 at the same moment. With policy checks alone, both pass and the company is £4,000 over budget. Here exactly one reservation is held and the other agent is refused with `budget_exhausted` (measured: 20 of 20 rounds).
- **A supplier about to ship.** A wholesaler receives an agent's order. Before it ships or charges, it calls live verification. That call confirms the buying organisation still authorises this exact order: the same supplier, checkout, terms hash and amount. The same receipt presented again is refused as `replayed`; presented to a different supplier, it is refused as `wrong_audience`.
- **A changed basket.** The basket changes after approval, for example a different delivery charge. The terms hash no longer matches, so the supplier is refused before committing and the agent asks again.
- **An agent withdrawn.** An agent is compromised, or its owner leaves. After revocation the next request is refused at once, and a hold the supplier has not yet verified is released.
- **A timeout after "complete".** The outcome is unknown, so the hold becomes `uncertain`. It is never retried automatically, and the authority service will not verify that reservation a second time, so a supplier that verifies cannot accept a second order on it; a person reconciles it.

## Architecture

Three parties are involved: the buying organisation's authority service (this reference implementation), the agent, and the supplier. Budgets, reservations, receipts and revocations live in PostgreSQL. A row lock plus `CHECK (held + committed <= limit)` makes oversubscription of a budget impossible, whatever the timing. Receipts are Ed25519-signed JWTs carrying no budget or policy data. Supplier verification and receipt consumption happen in one transaction of the authority service; the supplier's own commit is separate. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the sequence and the state machine, and [SPEC.md](SPEC.md) for the normative-style text.

## Limitations

- **A reference implementation for evaluating the draft, not a production service.** It uses one PostgreSQL database, with no high availability or multi-region deployment, no rate limiting and no operational tooling.
- **Measurements come from one Windows development machine.** They indicate behaviour; they are not capacity claims. Correctness does not depend on them.
- **This is not an approved UCP capability**, and no UCP council has reviewed it. The schemas' `$id` addresses under https://herewide.com resolve once they are hosted there; until then, use the files in [schemas/](schemas/).
- **Callers are trusted; authentication is the deployment's job.** The reference checks that an agent is active and spends only its own organisation's budgets, but it takes the agent's and the supplier's identities as arguments. A deployment must derive them from authentication and check that an agent owns a reservation before amending, using or settling it. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#trust-model-callers-and-authentication).
- **Key management is left to the implementer.** The tests generate signing keys in memory. Storing, rotating and publishing keys is outside this reference.
- **Amounts are integer minor units in one currency per budget.** Currency conversion is out of scope.
- **No independent security review has taken place.** [SECURITY.md](SECURITY.md) and the specification's security section describe the threat model as written, not an external assessment.

## Status, maintainer and licence

- **Status:** experimental draft 0.1, open for discussion with the UCP B2B Procurement and Local Services communities. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Maintainer:** [Herewide](https://herewide.com), which builds commercial infrastructure for agentic commerce and so has a commercial interest in this area. The draft is published under Apache-2.0 so that anyone can implement it without Herewide or its products.
- **Attribution:** ideas taken from public UCP discussions and other open work are credited in [SPEC.md](SPEC.md) section 2.
- **Security:** see [SECURITY.md](SECURITY.md). Report vulnerabilities privately through GitHub's private vulnerability reporting.
- **Licence:** Apache License 2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)), the same as the UCP specification. Contributions here are accepted under Apache-2.0 with a Developer Certificate of Origin sign-off. Contributions to the upstream UCP repositories separately require Google's CLA.
