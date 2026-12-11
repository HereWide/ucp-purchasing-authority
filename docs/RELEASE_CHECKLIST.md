# Release checklist

The repository was made public on 11 December 2026. No UCP discussion comment has been posted. This records the state on that date and what is left.

## Done

- [x] **Maintainer and home:** Herewide, at `https://github.com/HereWide/ucp-purchasing-authority` (public since 11 December 2026).
- [x] **Copyright:** `NOTICE` reads "The Herewide authors" (see decision 1).
- [x] **Security contact:** GitHub private vulnerability reporting ([SECURITY.md](../SECURITY.md)), enabled on the repository.
- [x] **Vendor namespace and schema `$id`s:** `com.herewide.*` under `https://herewide.com/ucp/schemas/`, a domain Herewide controls.
- [x] **Links** to the sibling repository are absolute GitHub URLs.
- [x] **Commit author:** the HereWide account's GitHub no-reply address, with no personal name or address.
- [x] **Experimental status** is stated in the README, the SPEC and the checkout extension schema.
- [x] **Sensitive-data scan** of the tree, the working copy and the whole history (private company and personal names, local paths, secrets, email addresses): no matches, 11 December 2026.
- [x] **Tests:** `npm test` passes (results in `results/latest.json`; earlier runs in `docs/BENCHMARK.md`).
- [x] **External review follow-up:** the concerns raised on 11 December 2026 were checked, the confirmed defects fixed with regression tests, and the trust model documented in [ARCHITECTURE.md](ARCHITECTURE.md#trust-model-callers-and-authentication).

## Left to do (each needs the founder's approval)

1. Host the schemas at their `$id` addresses on https://herewide.com (`/ucp/schemas/...`). Until then the README says they are not hosted and points to `schemas/`.
2. Post the prepared UCP discussion comment from the HereWide account.

## Decisions

1. **Copyright holder:** "The Herewide authors" is used until a legal entity exists. Replace it with the entity's name once one is registered.
2. **Credits:** SPEC.md section 2 credits public GitHub handles from UCP discussions. Keep them, shorten them to discussion numbers only, or ask those people first.
3. **Disclosure:** whether the public comment also says that the maintainer operates a business in the sector concerned (the README already states Herewide's commercial interest).
4. **Canonical home:** if the draft is later proposed upstream, text moved into UCP falls under Google's CLA.
