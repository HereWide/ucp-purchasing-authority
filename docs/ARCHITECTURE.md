# Architecture of the reference implementation

```
 agent ──reserve──▶ authority service ──(row lock on budget; CHECK held+committed<=limit)──▶ PostgreSQL
   │                     │
   │◀──receipt (JWS)─────┘
   │
   └──complete checkout + receipt──▶ supplier ──signature check (JWKS)──┐
                                        │                                │
                                        └──live verify (one transaction: receipt, reservation, requester, terms)──▶ authority service
                                        │
                                        └──commit order only on success; agent reports committed / failed / uncertain
```

| Piece | Where | Notes |
|---|---|---|
| Storage | `src/schema.sql` | Budgets, agents, reservations, receipts, append-only events. Money is bigint minor units. |
| Reservation | `Authority.reserve` | Share lock on the requester (revocation conflicts), exclusive lock on the budget row, idempotency by (requester, key, fingerprint). |
| Terms | `src/canonical.ts` | RFC 8785 subset: integers only, sorted keys; SHA-256, base64url. |
| Receipt | `Authority.issueReceipt` | Ed25519 compact JWS; `typ` pinned; pairwise `sub` per supplier; lifetime at most 300 s and never past the reservation. |
| Live verification | `Authority.verify` | Offline checks first, then one transaction that locks the receipt and reservation and consumes the `jti`. |
| Outcomes | `Authority.report`, `reconcile` | Commit at most the held amount; `uncertain` is never retried; a person reconciles. |
| Expiry | `Authority.expire` | `FOR UPDATE SKIP LOCKED`: any number of workers, each hold expires once. |
| Revocation | `Authority.revokeAgent` | One transaction; verified holds become `uncertain`, not released. |

A production service adds:
- authentication of agents and suppliers;
- policies and multi-stage human approval;
- key management;
- rate limits;
- the HTTP bindings in `schemas/`.

This repository keeps only what is needed to reproduce the protocol behaviour.
