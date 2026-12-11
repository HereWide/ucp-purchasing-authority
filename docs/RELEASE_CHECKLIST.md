# Release checklist

Nothing in this repository has been published, pushed or posted. This records the state on 11 December 2026 and what is left before publication.

## Done

- [x] **Maintainer and home:** Herewide, at `https://github.com/HereWide/ucp-purchasing-authority` (not yet created).
- [x] **Copyright:** `NOTICE` reads "The Herewide authors" (see decision 1).
- [x] **Security contact:** GitHub private vulnerability reporting ([SECURITY.md](../SECURITY.md)); it must be enabled on the repository when it is created.
- [x] **Vendor namespace and schema `$id`s:** `com.herewide.*` under `https://herewide.com/ucp/schemas/`, a domain Herewide controls.
- [x] **Links** to the sibling repository are absolute GitHub URLs.
- [x] **Commit author:** the HereWide account's GitHub no-reply address, with no personal name or address.
- [x] **Experimental status** is stated in the README, the SPEC and the checkout extension schema.
- [x] **Sensitive-data scan** of the tree, the working copy and the whole history (private company and personal names, local paths, secrets, email addresses): no matches, 11 December 2026.
- [x] **Tests:** `npm test` passes (results in `results/latest.json`; earlier runs in `docs/BENCHMARK.md`).

## Left before publication (each needs the founder's approval)

1. Create the repository under the HereWide organisation, private first. Push `main`, check the rendered README, enable private vulnerability reporting, then make it public.
2. Host the schemas at their `$id` addresses on https://herewide.com (`/ucp/schemas/...`), or state in the README that they are not hosted yet.
3. Post the prepared UCP discussion comment from the HereWide account, with the final repository link.

## Decisions

1. **Copyright holder:** "The Herewide authors" is used until a legal entity exists. Replace it with the entity's name once one is registered.
2. **Credits:** SPEC.md section 2 credits public GitHub handles from UCP discussions. Keep them, shorten them to discussion numbers only, or ask those people first.
3. **Disclosure:** whether the public comment also says that the maintainer operates a business in the sector concerned (the README already states Herewide's commercial interest).
4. **Canonical home:** if the draft is later proposed upstream, text moved into UCP falls under Google's CLA.
