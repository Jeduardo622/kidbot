# Reviewed deployment runbook

No deployment is performed by this implementation. Resolve the audience/privacy gates in `release-review.md` and obtain protected-path review before selecting a release SHA.

## Build and configuration

Keep the repository root as the Docker build context. Select the service-specific Railway JSON config explicitly; simply committing a nested config does not attach it to an existing service. Use `apps/agent-service/Dockerfile` or `apps/mcp-server/Dockerfile`. Both run as the non-root `node` user, use Node 20 and pnpm 8.15.8, and install from the frozen lockfile. The MCP image builds the widget before checking references and compiling the server. `.dockerignore` excludes credentials, dependencies and generated output.

Build locally:

```sh
docker build -f apps/agent-service/Dockerfile -t kidbot-agent-review .
docker build -f apps/mcp-server/Dockerfile -t kidbot-mcp-review .
```

## Release with processing disabled

Record the approved repository SHA, image digests, Railway environment and service IDs, prior image versions and exact-head CI. A push to main may redeploy services automatically. Check Deploy Verify and both affected services’ health commit before recording success. Preserve the private agent network boundary. Health and readiness describe the service process. The family release posture additionally requires `familyPlay: disabled`, a scriptless, no-store widget, a 410 retired fallback bundle and 403 on legacy MCP including calls without Origin. The nightly release check exercises those conditions without sending a child prompt.

The family store migrations run only through `migrateControlDatabase(pool)` with an explicitly supplied PostgreSQL pool. The checked-in server does not install migrations on startup. For a separately authorized database, first verify a backup restore in isolation, migration checksums, concurrent installation, role privileges, row ownership and service isolation. Keep hosted family ingress closed throughout. Use distinct parent and play hosts, a private job/verifier listener, pinned identity issuer and keys, an authenticated consent adapter and dedicated managed keys. Never load local test fixtures into a hosted installation.

## Releasing a future hosted installation

Obtain a signed-off identity/factor/recovery integration, jurisdiction-specific operator contact and notices, consent-verifier contract, purposes and recipient versions, approved account-level receipt reuse, and processor approvals for each project, model, endpoint, modality and purpose. Confirm private storage, backups, authenticated journal custody, retention, monitoring and the supported browser matrix with the owners. Unknown speech processing stays disabled. Securely inventory existing public objects and caches with the storage owner. Quarantine unmapped objects. Avoid deriving ownership from PINs, old sessions or historical filenames. Retire or restrict old buckets/domains with separate environment authorization; retiring the application route cannot retract cached URLs.

## Rollback and restore

1. Close both family ingress hosts and all internal work admission. Disable worker dispatch, cancel outstanding work on a best-effort basis and retain the epoch and deletion journals. Keep the legacy MCP, public-image and direct agent denial gates in place.
2. Restore only into an isolated store. Check migration history and recover the latest independently authenticated deletion journal. Invoke `reapplyDeletionJournal` before any service may connect. It reapplies tombstones and quarantines remaining accounts, play sessions, grants and jobs. The readiness attestation must stay closed while journal provenance or completeness is unresolved.
3. Reconcile private objects, processor outcomes and backups by validated scope. Track timeouts and failed leases until evidence arrives. Verify that stale grants, callbacks, exports and assets still fail. Preserve active-store, processor and backup results separately.
4. Roll forward with a reviewed compatible binary that enforces denial and understands every applied migration. If none is available, keep family ingress closed. Verify health commits, denied requests and zero new dispatch before considering promotion. Restarting a worker or reinstalling an old prototype must never recover authority.

## Operations

Monitor low-cardinality counts for decisions, dependency unavailability, callback conflicts, expired leases, failed migrations, age of pending cleanup, processor unknown outcomes and backup deadlines. Keep prompts, child identifiers, contact addresses, challenges, handles and vendor payloads out of logs. Investigate a growing backlog against the durable outbox and deletion step states. The weekly provider-quality evaluation is a separate workflow with its own production authorization. Child enablement and payment-based verification require explicit authorization. See the [execution record and gates](superpowers/plans/2026-12-02-parent-identity-activation.md).
