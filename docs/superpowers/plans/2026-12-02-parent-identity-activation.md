# Parent identity and device activation

## Execution checkpoints

Base is `c64734a4358b376116ae0cb1cc69acc9daa27f86`, the verified merge of PR #76. The local October design and its decision register govern the implementation. The selected journey covers children aged 4-6, 7-9 and 10-12. Realtime voice remains deferred.

Each row is a release checkpoint. An entry marked pending still requires implementation or executed evidence. Protected changes require routed verification and the review specified in AGENTS.md. The owner adopted a solo-maintainer release path in PR #81. Merging to main can deploy Railway services.

| Checkpoint | Contained change and acceptance evidence | State |
| --- | --- | --- |
| 1. Durable control store | PostgreSQL migrations, transaction helper and package tests. Race independent connections. Verify ownership, receipt uniqueness, rollback, lease loss, restart and migration history integrity. No public route until these pass. | PostgreSQL and routed verification passed in #77 |
| 2. Identity and recovery | Parent-origin BFF, managed OIDC code flow, restricted recovery, verified contact and action-bound step-up. Exercise wrong issuer/audience/session, fresh factors, old and new contacts, cooldown and loss of all factors. | Protected verification passed at 08ce999 in PR #78 |
| 3. Verified consent | Explicit purpose choices and notice delivery, signed attempt-bound server evidence, renewal and withdrawal. Exercise invalid/late/duplicate evidence, account deletion and store outage. | Signed receipt, ingestion, retry, UI and PostgreSQL tests exercised |
| 4. Profiles and devices | Owner-constrained profiles, exact-device two-screen confirmation, handoff, renewal, inactivity and revocation. Race confirmation and rotation at injected times. | PostgreSQL races, HTTP cookies and a supported Edge journey exercised |
| 5. First-party interfaces | Parent and play on distinct origins, minimal locked shell, accessible activation and independent resume, private settings and recovery. Exercise real cookies, BFCache, sibling switching and shared hardware. | Two independent Edge journeys and a visible-tab timeout test passed on real local services |
| 6. Play authorization | Gate MCP, direct agent requests, admission, every dispatch/retry, history, commit and asset/result delivery. Count provider dispatches and storage writes across each denial. | Four activities, exact approvals, denial and late delivery exercised with a synthetic agent |
| 7. Data lifecycle | Idempotent revocation, fixed retention, scoped deletion, unknown processor outcomes, restore fences, legacy cutover. Exercise crash/retry, late writes and restore before serving. | Real PostgreSQL dump/restore, scoped purge, worker lease and deadline tests exercised |
| 8. Release | Full synthetic journey in all bands, multiple devices and siblings. Exact-head CI/reviews, gated deployment/readback, operative rollback preserving tombstones and epochs. | Candidate denies hosted processing. Deployment evidence is recorded per merged commit. Vendor and counsel decisions remain outstanding |

## Acceptance-to-test matrix

| Priority and requirement | Evidence to require | Current evidence |
| --- | --- | --- |
| P0 Parent, sibling and device isolation | Composite FKs, immutable owners, HTTP child vs parent selectors, owned export reads | control-accounts, control-pairing-http, control-privacy and control-browser |
| P0 Atomic mutations and restart | Two PostgreSQL clients, migration replay and corruption rejection, rollback, restart, lost leases | control-migrations, control-devices, control-work and control-privacy |
| P0 Consent integrity and availability | Raw signed callback verification, duplicate/conflict/late/wrong scope or policy, re-consent after deletion, outage with zero dispatch | control-verifier, control-consent-ingestion, control-consent-ui, control-play |
| P0 Activation and renewal | Exact expiry boundary, concurrent confirmation, wrong bootstrap, fixation, identical lost-response retry, divergent reuse | control-devices, control-pairing, control-pairing-http, control-browser |
| P0 Recovery and shared hardware | Two evidence types, stable identity, cookie rotation, logout before issuance, old device invalid, back/visibility checks | control-parent-identity, control-entry, Identity.test.tsx, control-browser |
| P0 Provider and delivery gates | Instrument every dispatch, write and delivery, deny direct and no-Origin requests, private assets, forbid production test configuration | control-play, activatedAgent.test.ts, control-legacy, control-quarantine and retirement smoke |
| P0 Deletion and rollback | Multi-worker retry, unknown processor outcome, scope-validated absence, late uploads and tombstones after restore | control-privacy (real dump/restore, scoped replay, lost lease), control-quarantine, control-browser |
| P1 Independent play and optional purposes | Resume, one device revoked, remaining device works, foreground limits, optional withdrawal with typed play intact | control-browser (renewal and selective revoke), control-pairing and control-work |
| P1 Accessibility and retention | Keyboard, focus, touch targets, interruption/offline, fixed history/asset cutoffs and accurate backup status | Edge shared hardware and keyboard-addressable controls, consent/identity views, live status and offline cleanup. Assistive-technology and device-matrix sign-off outstanding |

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

### Family journey and enforcement checkpoint

The final integration uses separate parent and play origins, HTTP-only host cookies and a private service listener. The local identity service and verifier issue signed evidence. The ephemeral PostgreSQL store, BFF, browser, agent, workers, exports and private asset retrieval use the actual application components. The generator supplies invented local outputs. The operator console runs the same setup and can discard the entire fixture using `quit`.

| Executed gate | Observed result |
| --- | --- |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-browser.test.mjs` | Three Edge 158 tests passed. A visible shared parent tab locked at its authoritative idle deadline without any background request. One covers shared hardware, three age bands, sibling isolation, selective revocation and silent renewal. The other withdraws core consent, observes zero new agent dispatch, verifies a new receipt, reactivates, downloads a scoped export, deletes a child and checks cleanup evidence. A quarantine drill queued real consent, mail and deletion tasks, withheld all three worker sinks, then released and drained them. Only loopback requests were permitted. |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-pairing.test.mjs control-pairing-http.test.mjs` | Two-instance comparison and consumption, encrypted response retry, wrong owner/device, expired approval, device caps, reuse, concurrent approval and effective epoch accounting. |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-play.test.mjs control-privacy.test.mjs control-legacy.test.mjs` | All four activities via private HTTP, current processor approvals, private PNG scoped to grant, post-revocation denial, withheld late outputs, deletion retries and real pg_dump/pg_restore quarantine. |
| `node apps/mcp-server/test/support/run-control-tests.mjs control-quarantine.test.mjs control-operations.test.mjs` | Hosted shortcut rejection, read/receipt denial on both missing and unavailable restore permission, and aggregate queue counts with expired leases. |
| `node --test --test-name-pattern="privacy route publishes" apps/mcp-server/test/auth-startup-matrix.test.mjs` | Served HTML and repository disclosure agree. They describe disabled hosted processing and the limitations on historical public objects and copies. |
| `pnpm install --offline --frozen-lockfile` in the isolated integration checkout | Lockfile installed from the local cache. Pinned packages include the reviewed OIDC client, JOSE, PostgreSQL driver, QR encoder and browser automation driver. |

A failed or unknown external deletion response remains outstanding. The synthetic backup adapter represents this disposable local installation only. Edge reloaded the protected history entry during the observed run. Deployment and supported-device sign-off need separate evidence. Operators can inspect only aggregate counts and queue ages using `SELECT * FROM kidbot.control_backlog($1)` with trusted current epoch milliseconds. Profile identifiers and job payloads are omitted from the report.

The release requires a private contact and approved identity, verifier, recovery, data-minimization, retention, jurisdiction, accessibility, safety and provider installation records. The user confirmed that an approved provider is unavailable. Hosted migrations, bucket access changes, paid calls and enabling real child traffic remain outside this verification. Keep old objects quarantined until the storage owner inventories and restricts them. [Runbook](../../deployment-runbook.md).

The original secure-transport assertions still run with the explicit synthetic prototype launcher. An additional normal-listener test verifies HTTP 403 and zero downstream generation with a service token and malformed JSON. The targeted startup matrix ran seven cases successfully.

The local identity-erasure drill removes the mapped synthetic issuer/subject, outstanding codes and factor operations, verifies the provider inventory, and blocks late authorization. A different parent's identity and a surviving sibling remain accessible. A foreign issuer leaves the task outstanding. `control-idp-erasure.test.mjs` passed both real HTTP/PostgreSQL cases. Hosted identity erasure requires the selected provider’s authenticated integration.

Microsoft Edge 158 passed the three focused scenarios on Windows. Running Edge from a scrubbed Windows verification profile also exposed a browser startup failure before navigation. The release gate supports a pinned Chrome for Testing install with a private browser profile. CI installs it in the runner's temporary directory. PostgreSQL tests use bounded process concurrency, preserving the explicit concurrent database transactions within each case.

Consent renewal review on PR #79 reproduced a false withdrawal when replacing obsolete core and history bindings. Migration 007 now runs withdrawal side effects only for explicit termination. The PostgreSQL regression verifies history and assets survive routine replacement, old grant and job epochs cannot authorize work, and explicit withdrawal still revokes and schedules cleanup. The adjacent consent and work group passed 18 tests with zero skips.

### Release verification of PR #80

Full Stack passed on the reviewed consent correction at `1c71550` ([run](https://github.com/Jeduardo622/kidbot/actions/runs/47041037643)). The combined candidate passed the protected local suite at `1088f4e`, including all 60 database/service cases and all three pinned Chrome 159 journeys. An independent browser diagnostic on Chromium 158 and Microsoft Edge 158 observed a fresh sign-in page and no privileged navigation after Back. Both browsers explicitly reported that the document and a JavaScript network response prohibited caching. Neither restored a persisted snapshot during this test.

The first Linux run of #80 found a Redis-dependent legacy history fixture was starting the ordinary listener after cutover. An isolated Redis 7 container reproduced the HTTP 403. Using the synthetic prototype launcher for that one fixture restored its original assertions, including token stripping and metadata-only history (one pass, zero skips). The ordinary listener's separate retirement test continues to require HTTP 403 and zero downstream calls. The updated protected verification includes this container; the earlier local run omitted optional Redis tests.

### Protected release sequence

The sole maintainer authorized a normal merge after required CI and independent technical review. PR #81 documented the rule at main commit `b8cf1ae`. Both Railway services reported that commit. The legacy tool listener was still reachable before the retirement change. A content-free tool-list query returned HTTP 200 and advertised legacy tools. No generation request was submitted.

The retirement change moves denial and the empty-request deployment smoke ahead of the four family PRs. Its rollback procedure keeps ingress closed until an image has demonstrated the same denial. The family integration retains the scriptless widget, denied public routes, inert storage and private test fixtures from that release. The fuller disclosure applies to the synthetic first-party installation. Live release records are the main-branch CI and Deploy Verify runs on each PR’s merge commit. Production consent, provider and infrastructure decisions remain separate gates.
