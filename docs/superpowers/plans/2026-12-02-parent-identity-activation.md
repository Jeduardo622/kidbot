# Parent identity and device activation

## Execution checkpoints

Base is `c64734a4358b376116ae0cb1cc69acc9daa27f86`, the verified merge of PR #76. The local October design and its decision register govern the implementation. The selected journey covers children aged 4ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“6, 7ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“9 and 10ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“12. Realtime voice remains deferred.

Each row is a release checkpoint. An entry marked pending still requires implementation or executed evidence. Protected changes require independent security, test and human review. Merging to main can deploy Railway services.

| Checkpoint | Contained change and acceptance evidence | State |
| --- | --- | --- |
| 1. Durable control store | PostgreSQL migrations, transaction helper and package tests. Race independent connections. Verify ownership, receipt uniqueness, rollback, lease loss, restart and migration history integrity. No public route until these pass. | PostgreSQL and routed verification passed in #77 |
| 2. Identity and recovery | Parent-origin BFF, managed OIDC code flow, restricted recovery, verified contact and action-bound step-up. Exercise wrong issuer/audience/session, fresh factors, old and new contacts, cooldown and loss of all factors. | Protected identity candidate, unmounted |
| 3. Verified consent | Explicit purpose choices and notice delivery, signed attempt-bound server evidence, renewal and withdrawal. Exercise invalid/late/duplicate evidence, account deletion and store outage. | Pending |
| 4. Profiles and devices | Owner-constrained profiles, exact-device two-screen confirmation, handoff, renewal, inactivity and revocation. Race confirmation and rotation at injected times. | Pending |
| 5. First-party interfaces | Parent and play on distinct origins, minimal locked shell, accessible activation and independent resume, private settings and recovery. Exercise real cookies, BFCache, sibling switching and shared hardware. | Pending |
| 6. Play authorization | Gate MCP, direct agent requests, admission, every dispatch/retry, history, commit and asset/result delivery. Count provider dispatches and storage writes across each denial. | Pending |
| 7. Data lifecycle | Idempotent revocation, fixed retention, scoped deletion, unknown processor outcomes, restore fences, legacy cutover. Exercise crash/retry, late writes and restore before serving. | Pending |
| 8. Release | Full synthetic journey in all bands, multiple devices and siblings. Exact-head CI/reviews, gated deployment/readback, operative rollback preserving tombstones and epochs. | Pending |

## Acceptance-to-test matrix

| Priority and requirement | Evidence to require | Current evidence |
| --- | --- | --- |
| P0 Parent, sibling and device isolation | Composite FKs, immutable owners, HTTP child vs parent selectors, owned export reads | Pure policy tests from #76 only |
| P0 Atomic mutations and restart | Two PostgreSQL clients, migration replay and corruption rejection, rollback, restart, lost leases | PostgreSQL constraints, two-client, lease and restart tests in #77 |
| P0 Consent integrity and availability | Raw signed callback verification, duplicate/conflict/late/wrong scope or policy, re-consent after deletion, outage with zero dispatch | Pending |
| P0 Activation and renewal | Exact expiry boundary, concurrent confirmation, wrong bootstrap, fixation, identical lost-response retry, divergent reuse | Pending |
| P0 Recovery and shared hardware | Two evidence types, stable identity, cookie rotation, logout before issuance, old device invalid, back/visibility checks | Pending |
| P0 Provider and delivery gates | Instrument every dispatch, write and delivery, deny direct and no-Origin requests, private assets, forbid production test configuration | Pending |
| P0 Deletion and rollback | Multi-worker retry, unknown processor outcome, scope-validated absence, late uploads and tombstones after restore | Pending |
| P1 Independent play and optional purposes | Resume, one device revoked, remaining device works, foreground limits, optional withdrawal with typed play intact | Pending |
| P1 Accessibility and retention | Keyboard, focus, touch targets, interruption/offline, fixed history/asset cutoffs and accurate backup status | Pending |

## Release decisions

Use separate managed OIDC and verifiable parental-consent integrations. Production selection requires the identity provider's form-post, PKCE, user verification and recovery-continuity evidence. Counsel and the verifier must approve jurisdiction, operator/contact, method, account receipt reuse and per-purpose notice. Pending choices keep the corresponding production operation disabled. The callback mode and claim validation follow [OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html) and [OAuth Form Post](https://openid.net/specs/oauth-v2-form-post-response-mode-1_0.html).

The operator must document each processor, project, endpoint, model, modality, purpose, deletion and backup limits. Collect project-specific under-13 and retention approval before routing child content. A per-request storage setting supplies no account-level approval. [OpenAI under-18 guidance](https://developers.openai.com/api/docs/guides/safety-checks/under-18-api-guidance) and [API data controls](https://developers.openai.com/api/docs/guides/your-data).

The operator and counsel own the jurisdiction, notice, verification, disclosure and retention decisions. Procurement and security own contracts and a private contact for disputes. Product and safety own the supported device/accessibility and science-supervision sign-offs. Synthetic fixtures supply no legal or vendor attestation. [FTC COPPA guidance](https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions) and [16 CFR Part 312](https://www.ecfr.gov/current/title-16/chapter-I/subchapter-C/part-312).

## Verification record

Initial routing with `pnpm run route-task -- docs/superpowers/plans apps/mcp-server/src/auth apps/mcp-server/test apps/mcp-server/package.json pnpm-lock.yaml --json` exited 0 and classified the store slice as protected. PostgreSQL client dependencies serve the transactional store. Migrations will run only against an explicitly supplied pool. Hosted schema application, identity/verifier setup and child enablement require environment-specific authorization.

### PostgreSQL checkpoint

The first candidate adds three ordered SQL migrations, the migration runner, transaction and lease operations, and a hermetic test runner. The SQL is packaged alongside the compiled MCP service. Applying it remains an explicit operator operation. No request handler loads the store in this candidate.

| Test file under `apps/mcp-server/test` | Observed focused evidence on PostgreSQL 17 |
| --- | --- |
| `control-migrations.test.mjs` | Simultaneous installers, checksum mismatch, failed DDL rollback preserving preexisting data, independent readers and an actual server restart preserving a locked account and its epoch |
| `control-accounts.test.mjs` | Immutable identity/child ownership, exact purpose and receipt binding, callback replay/races, restrictions, action-proof consumption and recovery ownership |
| `control-devices.test.mjs` | Two contenders blocked on the same row lock, one grant/session, exact expiry, wrong device/confirmation denial, cap, immutable approval review and completed logout for shared sessions |
| `control-work.test.mjs` | Exact processor eligibility, dispatch fencing after a lock wait, atomic denial/outbox rollback, terminal job state, lease expiry and stale-worker acknowledgement |

The pure evaluator command `node --import tsx --test apps/mcp-server/test/child-policy.test.mjs` passed 189/189. Store tests run through `node apps/mcp-server/test/support/run-control-tests.mjs`, which starts an allowlisted child environment, password-protected loopback PostgreSQL, a fresh database per case and independent client pools. The test host needs PostgreSQL server binaries with `pg_config` on Unix or a PostgreSQL installation under Program Files on Windows. The driver and development declarations are both pinned at 8.23.1. The lockfile adds only the driver, declarations and their dependency tree.

Review fixes included binding the shared-device handoff to the parent session, preventing a heartbeat from extending inactivity, rejecting writes to consumed proofs and audit evidence, committing withdrawal with its purge event, and sampling trusted time after locks. Hosted database state, HTTP authorization, browser behavior and provider approvals remain separate checkpoints.

### Review of PR #77

The lost-response regression now verifies a short-lived encrypted response envelope, exact request binding and expiry cleanup. The policy-version regression checks the published notice version separately from its immutable database identifier. Both tests failed at the original PR head. The corrected accounts, devices and work suites passed 20 PostgreSQL cases and the expanded encrypted-delivery assertion passed independently. Full Stack CI passed at the original head `2ffa1e5`. The protected suite passed on commit `5942959`. [Hosted Full Stack](https://github.com/Jeduardo622/kidbot/actions/runs/47035390658) passed at that head.


### Identity and recovery checkpoint

The identity candidate adds the managed OIDC authorization code flow, separate subject mapping, parent sessions and entry permits, encrypted direct notice and recovery delivery, independent continuity evidence, cooling and revocation. The issuer callback uses signed ID tokens, exact issuer, audience, nonce, PKCE, state and an explicitly approved strong authentication class. Returning with a verified email alone cannot claim another account. The router, test issuer and UI components remain unmounted on deployed services at this checkpoint.

| Focused command and outcome | Acceptance |
| --- | --- |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-parent-identity.test.mjs`, 8 passed | Signed synthetic issuer and factor service, authentication and action binding, expiry after a lock wait, restricted and interrupted recovery, stable ownership, suppressed mail after deletion |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-http.test.mjs control-entry.test.mjs`, 2 passed | Host, origin, content type and direct browser navigation denial, one-time entry, cross-parent tokens and replay |
| `node ../../node_modules/vitest/vitest.mjs run --environment jsdom src/standalone/Identity.test.tsx` in the widget package, 4 passed | Sign-in, verified contact, factor and recovery presentation and interrupted state |

The OIDC client is pinned to 6.9.1. The isolated lockfile adds the client and its OAuth and JOSE dependencies. A production provider, verified recovery continuity method, private operator contact and production mail channel remain unapproved. The implementation includes no local password database.

### Consent, device and deletion checkpoint

The protected service-layer candidate adds verified receipt intake, explicit per-player purpose binding, pairing, renewable grants, scoped export and deletion, restore quarantine and aggregate operator reporting. No public listener or provider dispatch path mounts the new components in this checkpoint. The additive migration chain preserves existing schema checksums. The next release candidate must install access checks and retire the earlier play routes together.

Independent review found that policy was checked only at final issuance, allowing parent approval or polling to disclose a player after processor approval lapsed. Approval and polling now check current retention, verifier and processor eligibility under the ownership locks. Failure commits only the rate-limit charge. Other reviews identified expired consent being displayed as enabled, stale approvals consuming new grant capacity, and retry after a lost approval response. PostgreSQL and HTTP regressions cover all three. Scope-bound export streaming rechecks authorization before each chunk. Offline restore replays the authenticated journal before any normal worker can claim or dispatch work.

Focused commands are `node apps/mcp-server/test/support/run-control-tests.mjs control-verifier.test.mjs control-consent-ingestion.test.mjs control-pairing.test.mjs control-pairing-http.test.mjs control-privacy.test.mjs control-operations.test.mjs` and the widget's `FamilyConsent.test.tsx`. The third-party receipt is synthetic, all mail stays in a private test inbox and production family processing remains disabled. The preceding identity PR passed hosted Node 20 CI at `c0a0390` after its lock-barrier test was made compatible with Node 20.

Consent renewal review on PR #79 reproduced a false withdrawal when replacing obsolete core and history bindings. Migration 007 now runs withdrawal side effects only for explicit termination. The PostgreSQL regression verifies history and assets survive routine replacement, old grant and job epochs cannot authorize work, and explicit withdrawal still revokes and schedules cleanup. The adjacent consent and work group passed 18 tests with zero skips.
