# Release checklist (complete before publishing)

Nothing in this repository has been published. Each item below needs the copyright holder's decision.

- [ ] **Copyright holder:** set it in `NOTICE`, replacing the placeholder.
- [ ] **Security contact:** set it in `SECURITY.md`.
- [ ] **GitHub organisation and repository name:** update the `$id` URLs in `schemas/` and the links in `README.md` and `SPEC.md`.
- [ ] **Vendor namespace:** replace the placeholder `com.example.purchasing_authority` with a reverse-DNS name for a domain we control, and host the schema there, as UCP's namespace-authority rule requires.
- [ ] **Commit author:** rewrite the placeholder author (`Draft author (set before publishing)`) on the local commits, for example with `git rebase -i --root --exec "git commit --amend --reset-author --no-edit"` run by the publisher.
- [ ] **Licensing:** this repository is Apache-2.0 with a DCO for contributions. Contributions to the upstream UCP repositories separately require Google's CLA, which is a different agreement.
- [ ] **Credit:** decide whether to credit public GitHub handles from ucp discussion #563 by name in `SPEC.md` §2.1.
- [ ] **Clean checkout test:** run `npm install && npm test` in a fresh clone on a second machine, and record the results in `docs/BENCHMARK.md`.
- [ ] **Sensitive-data scan:** last run on 10 December 2026, with no matches for company names, personal data, local paths or secrets. Run it again just before publishing.

## Fresh-clone check (10 December 2026)

`git clone`, `npm install`, `npm test` in an empty directory on Windows 11, Node 26.8.1: all tests passed (see README). `package-lock.json` is now committed so `npm ci` reproduces exact dependency versions.
