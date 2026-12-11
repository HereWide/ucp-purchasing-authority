# Portable organisational purchasing authority for agentic commerce

**Status:** experimental draft (0.1, 10 December 2026). This is **not** an approved UCP capability. The extension name below uses the vendor namespace `com.herewide.shopping.purchasing_authority`, under a domain Herewide controls, as UCP's namespace authority rules require. Its schema is to be hosted at the matching https://herewide.com origin. A UCP council may rename it on adoption.

## 1. Problem

An agent may be technically able to complete a checkout without having authority to commit its organisation's money. The B2B Procurement charter (ucp#947, Phase 2) names "approval status and authorization challenges while approval authority remains with authorized humans and enterprise systems". UCP today has no portable way to answer the supplier's question: *did this organisation authorise this commitment, on these terms, now?*

Discussion ucp#563 identifies the failure mode that per-checkout policy checks cannot prevent. Several agents of one organisation each pass the spend policy, concurrently, and together exceed the shared budget.

## 2. What exists, and how this complements it

| Existing | Covers | Does not cover |
|---|---|---|
| UCP checkout `requires_escalation` / buyer review with `continue_url` | Pausing a checkout for a human | Organisation-wide budgets; proof for the supplier |
| UCP identity linking | Who the buyer is at the supplier | Whether the organisation authorised this amount |
| AP2 mandates (`dev.ucp.common.payment.ap2_mandate`) | The user's authorisation of a checkout and a payment, as signed mandates | A hold against an organisation's budget shared by concurrent agents |
| ucp#417 transaction accountability | Signed pre- and post-execution receipts (Ed25519, RFC 8785 hashing) binding what was authorised to what was executed, verifiable by third parties | Atomic holds against a shared budget; a live, single-use check by the supplier before it commits |
| ucp#1163 purchase records | Records both sides can match: on whose behalf, who triggered each change, once-only execution, and "outcome unknown" as a recognised result | Budget holds; proof of authority for the supplier |
| Procurement and ERP approval systems | Policy, approvals and budgets inside the buying organisation | A portable, verifiable statement that suppliers' agents can check |

### 2.1 Prior discussion this builds on (ucp discussion #563, read 10 December 2026)

- **amitpaz1, `agentgate-ucp`** (MIT, github.com/agentkitai/agentgate-ucp): a buyer-side MCP proxy. It parks over-policy purchases for out-of-band approval, replays with the original idempotency key, and keeps hash-chained evidence.
- **fablerlabs:** expiry must be a terminal state distinct from denial, plus `superseded`. Approval should be bound to a canonical digest of the request, and resolution credentials should be single-use.
- **westonale (Boson):** gate the money after checkout with non-custodial escrow until delivery.
- **omonzanel (Credian):** separation of duties. The requester can never approve its own request, and the approval is bound to the operator, policy version, total, currency, payee, expiry and digest.
- **domondi1:** per-checkout policy lets concurrent purchases together exceed a budget. Make the policy check an **atomic reservation**, held while parked for approval, then settled to the merchant's authoritative total or released. domondi1 points to an experimental implementation of that reservation logic for x402 payments (Inferrail).

This draft does not claim the reservation idea as new, nor signed authorisation receipts bound to a canonical hash (ucp#417), digest-bound single-use approvals (#563) or an explicit unknown-outcome result (ucp#1163). It contributes:

1. a precise, testable definition of that reservation, covering its lifecycle, idempotency, expiry, ambiguity and reconciliation;
2. a portable receipt bound to the terms, which a supplier can verify live (§4.3–4.4), so that buyer-side and supplier-side enforcement compose;
3. JSON schemas;
4. a small reference implementation with reproducible concurrency, replay and revocation tests.

It adopts the separation-of-duties and digest-binding points above, and treats `expired` as distinct from refusal.

What this draft combines, as far as we know not yet in one proposal, is a **reservation-backed authority receipt**: issued only against an atomic hold, and verified **live** and consumed once by the supplier before any irreversible step. The buying organisation (or its procurement system) remains the authority over its own policies. The protocol only lets that authority travel with the checkout, and be enforced consistently across independent suppliers.

## 3. Roles

- **Buying organisation:** owns budgets, policies and approvals, and may run them in its own procurement or ERP system.
- **Authority service:** acts for the buying organisation. It holds budget reservations, issues receipts and answers live verification. It can be the organisation's procurement system, a gateway, or a provider acting for it.
- **Agent:** requests authority before completing a checkout.
- **Supplier (business):** verifies the receipt live before committing.

## 4. Behaviour

### 4.1 Reservation lifecycle

```
            reserve (atomic)                commit(actual <= held)
   (none) ─────────────────▶  held ──────────────────────────────▶ committed
                                │  ╲ release / failed
                                │   ╲─────────────────────────────▶ released
                                │  expiry (worker, exactly once)
                                ├───────────────────────────────▶ expired
                                │  ambiguous outcome (timeout after the supplier was asked to commit)
                                └───────────────────────────────▶ uncertain ──reconcile (a person)──▶ committed | released
```

The reservation follows these requirements:

- **Atomicity (MUST):** for every budget, `held + committed <= limit` at all times, including under any number of concurrent requests. The reference implementation locks the budget row and backs the invariant with a database CHECK constraint.
- **Idempotency (MUST):** a request is identified by (requester, idempotency key). Repeating it with the same fingerprint (budget, supplier, terms hash) returns the same reservation. Repeating it with a different fingerprint is refused with `idempotency_conflict`.
- **Ownership (MUST):** a requester may reserve only against a budget of its own organisation. A budget of another organisation is refused as `unknown_budget`, indistinguishable from one that does not exist. Every later operation on a reservation is limited to the requester that made it, or to the organisation's administrators for revocation and reconciliation.
- **Expiry (MUST):** holds expire. Expiry releases each hold exactly once, even with many workers.
- **Ambiguity (MUST NOT retry):** if the agent cannot know whether the supplier committed, the reservation becomes `uncertain`. The amount stays held. It is never retried automatically, and the agent cannot settle it. A person reconciles it with evidence from the supplier.
- **One commitment per reservation:** once a supplier has verified a receipt for a reservation, no other receipt for that reservation verifies, and its terms can no longer be amended. The agent reports the outcome instead.
- **Partial commitment:** committing less than held releases the remainder. Committing more than held is refused (`amount_exceeds_authority`).

### 4.2 Material terms and their hash

The *material terms* are the currency, the total amount, the line items, delivery, and tax. They are hashed as `base64url(SHA-256(JCS(terms)))`, where JCS is RFC 8785. All money values are integers in minor units; floating-point numbers are refused. The buyer and the supplier compute the hash independently from the terms they each hold.

Any change to the material terms creates a new terms version and withdraws every outstanding receipt. Terms cannot change after a supplier has verified the reservation (§4.1). If the change increases the amount, the budget must be re-checked, and approval must be obtained again when policy requires it.

### 4.3 Authority receipt

A compact JWS (RFC 7515), with:

- header `{"alg":"EdDSA","kid":…,"typ":"purchasing-authority+jwt"}`, signed with Ed25519 (RFC 8032, RFC 8037);
- public keys at the authority service's JWKS URL.

Claims (`schemas/authority-receipt.claims.schema.json`):

| Claim | Meaning |
|---|---|
| `iss` | The authority service |
| `aud` | The supplier's identifier. A receipt is valid at one supplier only |
| `sub` | The requester (agent or person), as a **pairwise** identifier per supplier |
| `org` (optional) | The organisation, pairwise per supplier |
| `checkout_id` | The supplier's checkout session |
| `terms_sha256` | Hash of the material terms (§4.2) |
| `currency`, `amount_minor` | The authorised total |
| `reservation_id` | Opaque reference used in live verification |
| `policy_version`, `approval_id` (optional) | Which policy and which approval applied |
| `iat`, `exp`, `jti` | Lifetime of at most 5 minutes and never beyond the reservation's own expiry; `jti` is single use |

**Data minimisation (MUST):** a receipt discloses no budget amounts, policy contents, employee identities or internal identifiers.

### 4.4 Live verification (the normative part)

Immediately before any irreversible step (charging, accepting a purchase order, dispatching), the supplier **MUST**:

1. Check the signature against the published key, with `alg` pinned to `EdDSA`, `typ` checked, and `iss`, `aud` and `exp` validated with at most 5 s of clock tolerance.
2. Compare `terms_sha256` with the hash of the terms it is about to commit to, and `checkout_id` with the checkout it is about to complete.
3. Call the authority service's live verification endpoint (`schemas/verify.request.schema.json`). In one transaction, the service:
   - checks that the receipt has not been consumed (`replayed`), withdrawn or expired;
   - checks that the audience matches;
   - checks that the reservation is still `held` and unexpired;
   - checks that the terms version is unchanged;
   - checks that no other receipt for the same reservation has already been verified (`replayed` otherwise): one reservation authorises one commitment;
   - checks that the requester is still authorised (`agent_revoked` otherwise);
   - only then consumes the `jti`.
4. Proceed only on success. On any refusal, it MUST NOT commit.

A valid signature alone is **never** sufficient. It proves that a receipt was issued, not that the authority still exists. Offline, signature-only acceptance is out of scope and unsafe.

The authority service and the supplier are independent systems, and there is no distributed transaction between them. Verification is atomic only within the authority service. The supplier's own commitment is a separate step that can fail or time out after a successful verification; that is why a verified hold is never released automatically, and why `uncertain` and reconciliation exist.

After the supplier's outcome is known, the agent reports `committed` (with the actual amount), `failed` (which releases the hold) or `uncertain`.

### 4.5 Revocation

Revoking a requester is a single transaction. It:

- marks the requester revoked;
- withdraws unconsumed receipts;
- releases holds that no supplier has verified;
- marks verified holds `uncertain`, because a supplier may already have committed.

The next request or verification fails closed. Nothing is cached, so there is no propagation delay to wait out. Revocation cannot undo an external transaction a supplier has already committed; refunds and cancellations are between the organisation and the supplier.

### 4.5a Buyer-side and supplier-side responsibilities

| Responsibility | Buyer side (agent, its gateway or its procurement system) | Supplier side (business) |
|---|---|---|
| Evaluate the organisation's policy | MUST, before asking any supplier to commit | Never sees the policy |
| Reserve against the shared budget | MUST, atomically (§4.1) | Not involved |
| Obtain human approval when policy requires it | MUST; the requester cannot approve its own request | MAY signal `requires_escalation` |
| Carry the receipt with `complete_checkout` | SHOULD, when the supplier declares the extension | MUST verify it live when the extension is `required` |
| Report the outcome (`committed`, `failed`, `uncertain`) | MUST; never retry an uncertain outcome automatically | SHOULD expose order status so the buyer can reconcile |

**Two enforcement modes** follow from this table:

- **Supplier-verified:** both sides take part, so a forged, replayed or out-of-date authority is refused at the point of commitment.
- **Buyer-enforced:** only the buyer side takes part, for example when buying from a supplier that does not support the extension. Concurrent overspend is still prevented, because the reservation happens before the agent commits. Nothing, however, stops an agent that bypasses its own gate. Card or escrow controls can complement this mode.

Implementations SHOULD record which mode applied to each commitment.

### 4.6 Binding to UCP checkout (experimental extension)

Written against UCP release 2026-08-25. A business that accepts or requires authority declares the extension in its profile's `capabilities` map, extending `dev.ucp.shopping.checkout`:

```json
"com.herewide.shopping.purchasing_authority": [{
  "version": "2026-12-10",
  "extends": "dev.ucp.shopping.checkout",
  "spec": "https://github.com/HereWide/ucp-purchasing-authority/blob/main/SPEC.md",
  "schema": "https://herewide.com/ucp/schemas/purchasing-authority/ucp-checkout-extension.json",
  "config": { "required": true, "accepted_issuers": ["https://authority.example"] }
}]
```

The binding works as follows:

- **Complete request** (`POST /checkout-sessions/{id}/complete`): carries `purchasing_authority: { "receipt": "<JWS>" }`.
- **Receipt missing, or refused:** the business does not complete. It responds with the checkout in status `requires_escalation`, with an error message (`type: "error"`, `severity: "requires_buyer_review"`) whose `code` is the refusal reason (for example `approval_pending` or `budget_exhausted`). UCP requires a `continue_url` with that status: it points to the buying organisation's approval page when the issuer supplies one, and otherwise to the business's own checkout page.
- **Receipt verified:** the business completes the checkout as usual and reports order events as usual.

## 5. Failure cases (stable reason codes)

| Reason | HTTP | Meaning | Supplier action |
|---|---|---|---|
| `budget_exhausted` | 409 | Not enough budget at reservation | Do not commit; escalate |
| `idempotency_conflict` | 409 | Same key, different request | Fix the client |
| `invalid_signature` | 403 | Bad signature, wrong `alg`/`typ`, or unknown key | Do not commit |
| `wrong_audience` | 403 | The receipt was issued for another supplier | Do not commit |
| `terms_mismatch` | 409 | The terms or the checkout differ from those authorised | Ask for re-authorisation |
| `receipt_expired` | 410 | Past `exp` | Ask for a new receipt |
| `receipt_withdrawn` | 410 | The terms changed, or the authority was revoked | Ask for a new receipt |
| `replayed` | 410 | The receipt, or another receipt for the same reservation, was already used | Do not commit a second time |
| `agent_revoked` | 403 | The requester's authority was revoked | Do not commit |
| `not_held` | 409 | The reservation is not held (released, expired, committed or `uncertain`), or a supplier has already verified it, so it can no longer be amended | Do not commit |
| `amount_exceeds_authority` | 409 | The committed amount is above the held amount | Fix the amount |
| `already_committed` | 409 | A different amount was already committed for this reservation | Reconcile |
| `currency_not_allowed` | 422 | The terms' currency is not the budget's or reservation's currency | Do not commit |
| `invalid_amount` | 422 | The amount is not a positive integer in minor units | Fix the client |
| `not_uncertain` | 409 | Reconciliation of a reservation that is not `uncertain` | None |
| `unknown_agent`, `unknown_budget`, `unknown_reservation` | 404 | No such requester, budget or reservation | Fix the client |

## 6. Security considerations

The draft defends against the following threats:

- **Double spending:** prevented by atomic reservation against a shared budget, with the invariant enforced in storage.
- **Spending another organisation's budget:** the requester's organisation must match the budget's (§4.1). The authority service authenticates requesters and suppliers itself; the reference implementation assumes this and documents what each call trusts (docs/ARCHITECTURE.md, "Trust model").
- **Duplicate orders:** blocked, at suppliers that verify, by idempotency keys, a single-use `jti`, one verification per reservation, and idempotent commit for the same amount.
- **Replay:** blocked by the single-use `jti` under a row lock, short lifetimes and audience binding.
- **Forgery:** Ed25519 keys stay with the authority service, and the algorithm is pinned. The live check fails for a forged receipt, because no matching held reservation exists.
- **Revocation races:** revocation and reservation take conflicting locks on the requester. Verification checks requester status in the same transaction that consumes the receipt. Every transaction takes its locks in one order (requester, reservation, budget, receipts), so these races do not deadlock; the tests race them.
- **Changed quotes:** the terms hash binds the receipt, and any change withdraws outstanding receipts.
- **Malicious supplier responses:** a supplier can only consume a receipt it was given. It cannot commit or release reservations. Ambiguous outcomes are reconciled by people, never retried.

The draft has known limits:

- A leaked receipt can be used by whoever holds it, within its lifetime, at the named supplier only. Mitigations are the 5-minute lifetime and audience binding. Sender-constraining with DPoP (RFC 9449) is a candidate for a later version.
- Supplier identity is the identifier the supplier publishes. Binding it to the supplier's UCP profile keys is future work.

## 7. Privacy considerations

Receipts carry pairwise identifiers and no budgets, policies or personal data. Verification responses return only the reservation reference, the amount and the currency. Suppliers learn that an organisation authorised a specific commitment, and nothing about its other spending.

## 8. Open questions for the council

1. Where does this belong: in the B2B Procurement TC, as a common capability usable by Local Services (equipment hire), or in the proposed incubator (ucp#1192)?
2. Should verification also be offered as an MCP or A2A binding, beyond REST?
3. How should the receipt relate to AP2 mandates when both are present: should one reference the other?
4. Should suppliers be able to discover the authority service from the platform profile, rather than from the receipt issuer?
5. Should `superseded` (a requester withdrawing a stale request) be a terminal state alongside `expired` and `released`? This was raised in #563.
6. Should an out-of-band escalation delivery hint (a webhook or callback) accompany `continue_url` for unattended agents, as #563 proposes?
