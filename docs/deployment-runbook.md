# Reviewed deployment runbook

Hosted child play remains retired. The first-party family installation is available for synthetic local verification. The public MCP service serves a setup-unavailable widget. Parent identity, verified consent and device activation are unavailable on this host. Keep child processing disabled throughout deployment and recovery.

## Build and configuration

Keep the repository root as the Docker build context. Select the service-specific Railway JSON config explicitly; simply committing a nested config does not attach it to an existing service. Use `apps/agent-service/Dockerfile` or `apps/mcp-server/Dockerfile`. Both run as the non-root `node` user, use Node 20 and pnpm 8.15.8, and install from the frozen lockfile. The MCP image builds the widget before checking references and compiling the server. `.dockerignore` excludes credentials, dependencies and generated output.

Build locally:

```sh
docker build -f apps/agent-service/Dockerfile -t kidbot-agent-review .
docker build -f apps/mcp-server/Dockerfile -t kidbot-mcp-review .
```

## Configuration and release verification

Use the operator's recorded Railway project, environment and service IDs. Preserve the production configuration and keep the agent on the private network. The agent and MCP still perform startup and dependency-readiness checks. A configured provider key or a green health check does not authorize generation. The retired agent skips legacy image-storage initialization and cleanup.

1. Record the merged SHA, exact-commit CI run, affected services, deployment IDs and image digests. A push to main can deploy automatically. The committed Railway watch patterns determine which services must report that SHA. Check both service identities if the affected paths cannot be established.
2. Inspect the automatic Deploy Verify run. It reads the public MCP health endpoint and the downstream agent release information, then verifies the retirement posture. For each affected service, match the merged commit to its release metadata and successful Railway deployment. A healthy previous release cannot establish promotion.
3. The MCP health response must report `familyPlay: disabled`, `legacyWidget: retired` and downstream `legacyImageStorage: retired`. Both widget entry pages must be scriptless, prohibit microphone access and use `Cache-Control: no-store`. The fallback bundle returns HTTP 410. An empty POST to MCP without an Origin returns HTTP 403 and `first_party_activation_required`.
4. Record the result of these zero-generation checks. They send no child prompts, create no profiles and fetch no historical assets. The nightly smoke and the named manual legacy production smokes use the same retirement probe. The separate weekly provider-output evaluation uses synthetic cases and has its own authorization for provider spend.

## Containment and rollback

If a release serves legacy content, returns an unexpected status or reports a different commit, stop promotion. Keep affected ingress closed using the environment's authorized containment procedure. Preserve diagnostic evidence, the recorded release identifiers and existing data controls. Do not restore an earlier image that accepts legacy MCP calls, direct generation or public image delivery.

Roll forward with a reviewed image that enforces denial. A rollback target is eligible only if its exact image and compatible configuration have already demonstrated the same denial on both services. If no such image exists, keep ingress closed. Verify the deployed commit and repeat the empty-request retirement checks before reopening the inert public surface. SIGTERM/SIGINT drain service processes during replacement.

## Historical images and privacy

Retiring the application routes does not retract old object URLs, downloaded copies or external caches. The retired agent does not sweep the former bucket. Have the storage owner inventory historical objects and cache exposure under separate environment authorization. Quarantine unmapped objects and record access restrictions and confirmed cleanup by scope. Existing profile IDs, PINs and filenames do not establish ownership. No hosted database migration, object deletion or bucket-permission change is part of this release.

## Family control store

The family store migrations run only through `migrateControlDatabase(pool)` with an explicitly supplied PostgreSQL pool. The checked-in server does not install migrations on startup. For a separately authorized database, first verify a backup restore in isolation, migration checksums, concurrent installation, role privileges, row ownership and service isolation. Keep hosted family ingress closed throughout. Use distinct parent and play hosts, a private job/verifier listener, pinned identity issuer and keys, an authenticated consent adapter and dedicated managed keys. Never load local test fixtures into a hosted installation.

## Releasing a future hosted installation

Obtain a signed-off identity/factor/recovery integration, jurisdiction-specific operator contact and notices, consent-verifier contract, purposes and recipient versions, approved account-level receipt reuse, and processor approvals for each project, model, endpoint, modality and purpose. Confirm private storage, backups, authenticated journal custody, retention, monitoring and the supported browser matrix with the owners. Unknown speech processing stays disabled. Securely inventory existing public objects and caches with the storage owner. Quarantine unmapped objects. Avoid deriving ownership from PINs, old sessions or historical filenames. Retire or restrict old buckets/domains with separate environment authorization; retiring the application route cannot retract cached URLs.

## Family store restore

1. Close both family ingress hosts and all internal work admission. Disable worker dispatch, cancel outstanding work on a best-effort basis and retain the epoch and deletion journals. Keep the legacy MCP, public-image and direct agent denial gates in place.
2. Restore only into an isolated store. Check migration history and recover the latest independently authenticated deletion journal. Invoke `reapplyDeletionJournal` before any service may connect. It reapplies tombstones and quarantines remaining accounts, play sessions, grants and jobs. The readiness attestation must stay closed while journal provenance or completeness is unresolved.
3. Reconcile private objects, processor outcomes and backups by validated scope. Track timeouts and failed leases until evidence arrives. Verify that stale grants, callbacks, exports and assets still fail. Preserve active-store, processor and backup results separately.
4. Roll forward with a reviewed compatible binary that enforces denial and understands every applied migration. If none is available, keep family ingress closed. Verify health commits, denied requests and zero new dispatch before considering promotion. Restarting a worker or reinstalling an old prototype must never recover authority.

## Operations

Monitor low-cardinality counts for decisions, dependency unavailability, callback conflicts, expired leases, failed migrations, age of pending cleanup, processor unknown outcomes and backup deadlines. Keep prompts, child identifiers, contact addresses, challenges, handles and vendor payloads out of logs. Investigate a growing backlog against the durable outbox and deletion step states. The weekly provider-quality evaluation is a separate workflow with its own production authorization. Child enablement and payment-based verification require explicit authorization. See the [execution record and gates](superpowers/plans/2026-12-02-parent-identity-activation.md).
