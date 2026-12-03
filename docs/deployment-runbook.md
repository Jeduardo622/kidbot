# Reviewed deployment runbook

This release retires hosted child play. The public MCP service serves a setup-unavailable widget. Parent identity, verified consent and device activation are unavailable on this host. Keep child processing disabled throughout deployment and recovery.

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
