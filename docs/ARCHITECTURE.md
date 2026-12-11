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
| Reservation | `Authority.reserve` | Share lock on the requester (revocation conflicts), an advisory lock per (requester, key) so duplicates replay, exclusive lock on the budget row, idempotency by (requester, key, fingerprint). |
| Terms | `src/canonical.ts` | RFC 8785 subset: integers only, sorted keys; SHA-256, base64url. |
| Receipt | `Authority.issueReceipt` | Ed25519 compact JWS; `typ` pinned; pairwise `sub` per supplier; lifetime at most 300 s and never past the reservation. |
| Live verification | `Authority.verify` | Offline checks first (signature, terms hash, checkout), then one transaction that locks requester, reservation and receipt and consumes the `jti`. One verification per reservation. |
| Outcomes | `Authority.report`, `reconcile` | Commit at most the held amount; `uncertain` is never retried, and only `reconcile` settles it. |
| Expiry | `Authority.expire` | `FOR UPDATE SKIP LOCKED`: any number of workers, each hold expires once. |
| Revocation | `Authority.revokeAgent` | One transaction; verified holds become `uncertain`, not released. |
| Lock order | everywhere | Requester, reservation, budget (several in id order), receipts, so concurrent operations do not deadlock. |

## Trust model: callers and authentication

The reference has no network layer and no authentication. Every method trusts its arguments, as a library inside the authority service would. A deployment MUST supply the following before calling it:

| Call | Who may make it | What the deployment must establish first |
|---|---|---|
| `reserve` | An agent | `agentId` is the authenticated agent making the request, never a value taken from the request body. The reference then enforces that the agent is active and that the budget belongs to the agent's organisation; another organisation's budget is refused as `unknown_budget`, exactly like a budget that does not exist. |
| `amendTerms`, `issueReceipt`, `report` | The agent that made the reservation | These take only a reservation id. The deployment must check that the authenticated agent owns the reservation (`reservations.agent_id`); otherwise an agent that learns another's reservation id could amend, use or settle it. |
| `verify` | A supplier | `merchant` is the authenticated supplier's identity (for example from mutual TLS or a signed request), never a value taken from the request body. Audience binding and single use protect receipts only if this holds. |
| `revokeAgent`, `reconcile` | The organisation's administrators | Never the agent itself: an agent must not settle its own `uncertain` hold. |
| `expire` | Workers | Not exposed to agents or suppliers. |

Receipts are bearer tokens for at most five minutes, usable only at the named supplier and only once. Suppliers authenticate the issuer by its published JWKS; key storage and rotation are left to the implementer.

A production service adds:
- authentication of agents and suppliers, as above;
- policies and multi-stage human approval;
- key management;
- rate limits;
- the HTTP bindings in `schemas/`.

This repository keeps only what is needed to reproduce the protocol behaviour.
