# Security

This repository holds a reference implementation for discussion. It is not a hardened service and has not been audited.

**Reporting:** please report suspected vulnerabilities in the protocol or the code privately through GitHub's private vulnerability reporting (the **Security** tab of https://github.com/HereWide/ucp-purchasing-authority, "Report a vulnerability"), not in a public issue.

**What the design defends against:** double spending under concurrency, duplicate orders, receipt replay, forged receipts, revocation races, changed quotes, and unsafe retries of ambiguous outcomes. See SPEC.md §6 for each defence and its test.

**Known limits:**
- A leaked receipt can be used within its five-minute lifetime, at its one supplier only. Sender-constraining with DPoP (RFC 9449) is planned.
- Supplier identity is the identifier the supplier publishes.
- Signing keys in the reference implementation are generated in memory per process. A real service keeps them in a key-management system and rotates them through the JWKS.

**What it never does:** store payment card data, perform payments, or retry an irreversible step automatically.
