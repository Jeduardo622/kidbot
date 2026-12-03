# Kidbot Monorepo

See [the v1 acceptance contract](docs/v1-acceptance.md) for the current product scope, release gates and implementation evidence.

Product direction (2026-09-13): retain the child-facing 4–12 audience and plan standalone delivery, not an adult-operated ChatGPT app. See [child product direction and parent-identity options](docs/child-product-direction.md). The standalone delivery and recoverable parent identity are design work, not implemented capabilities.

Kidbot is a safety-first creative playground for kids. This monorepo hosts the MCP bridge, the Kidbot web widget, and the kid-safe agent service.

Release status: supervised-beta implementation, not public-launch approval. Voice uses typed text and optional browser speech, not Realtime audio. The current 4–12 audience is incompatible with the ChatGPT directory's under-13 targeting restriction; resolve distribution and privacy review before submission. See [release review](docs/release-review.md).

## Prerequisites

- Node.js 20+
- pnpm 8.15.8 (the lockfile/CI version)

## Quickstart

```bash
pnpm install --frozen-lockfile
cp .env.example .env            # then set OPENAI_API_KEY and AGENT_SERVICE_TOKEN
pnpm run build:widget
pnpm run dev
```

The `dev` script runs the widget (Vite), MCP server, and agent service together. Open the Vite URL it prints (usually `http://localhost:5173`): in development the widget installs a small bridge that forwards `window.openai.callTool` to the local MCP server (`VITE_MCP_URL`, default `http://localhost:3000/mcp`), so every tab works in a plain browser without ChatGPT. Once the services are running you can also connect them to ChatGPT or other MCP clients.

The agent service refuses to start without `OPENAI_API_KEY` unless `FALLBACK_WIDGET=1` or `KIDBOT_STUB_PROVIDER=1` is set explicitly; stub content is fixed fixtures that ignore the request, so it must never be served by accident. Both `/healthz` endpoints report the live provider mode (`provider.mode` on agent-service, `agentService.provider` on MCP).

### Verification

Route a task before implementation, either with explicit repository paths or a Git comparison base:

```bash
pnpm run route-task -- apps/web-widget/src tests --json
pnpm run route-task -- --base main --json
```

Text output includes each advisory recommendation and its reason:

```text
classification: standard
specialist: tester (path:apps/web-widget/src/components/ComicBoard.tsx) -> .agents/specialists/tester.md
specialist: ui-hardener (path:apps/web-widget/src/components/ComicBoard.tsx) -> .agents/specialists/ui-hardener.md
```

JSON output exposes the same deterministic recommendation data for tooling:

```json
{
  "classification": "standard",
  "specialists": [
    {
      "id": "tester",
      "instructions": ".agents/specialists/tester.md",
      "reasons": ["path:apps/web-widget/src/components/ComicBoard.tsx"]
    },
    {
      "id": "ui-hardener",
      "instructions": ".agents/specialists/ui-hardener.md",
      "reasons": ["path:apps/web-widget/src/components/ComicBoard.tsx"]
    }
  ]
}
```

These recommendations are advisory: engineers may follow a recommended contract manually or dispatch a matching specialist in an authorized interactive session. The router does not spawn or execute specialists, and a recommendation does not count as human approval. CI only logs recommendations from the existing `$RUNNER_TEMP/harness-route.json` report; it does not require specialist artifacts or perform provider-specific orchestration.

Verify the same bounded scope before finalization:

```bash
pnpm run verify-change -- apps/web-widget/src tests
pnpm run verify-change -- --base main
```

Classification precedence is `protected` > `standard` > `review-only`. Protected scopes select `pnpm run verify:local`. Independent human review is the default. A sole maintainer can use the documented independent technical review and CI path. Invalid, external, empty, unreadable-policy, and unresolved-Git scopes fail closed. Exit code `0` means routing or selected verification completed successfully; a nonzero exit means the scope was rejected, could not be resolved, or verification failed. The harness is secret-free and never dispatches manual production workflows.

Standard verification runs lint, typecheck, package and root tests, and MCP compatibility. CI invokes `verify-change` once for this broad verification, then retains only build, Redis-specific, and other CI-specific checks instead of repeating the same suites.

Documentation-only (`review-only`) changes still receive the full `verify:local` baseline in CI. CI parses the router's JSON into an exact classification and enables this fallback only for `review-only`; malformed or missing routing output fails closed.

Explicit paths may be files or existing directories. Directories expand recursively and deterministically to tracked and nonignored untracked files; ignored generated content such as `node_modules` is excluded. A new file can be pre-routed by its existing containing directory, while nonexistent paths remain invalid. Git-derived routing also includes nonignored untracked files.

Files that match no explicit policy rule, including SVG and project-specific extensions, receive the deterministic `default-standard` fallback. Explicit protected and review-only rules still take precedence, so Markdown is not upgraded by a catch-all standard pattern.

Run the exact secret-free harness suite with `pnpm run test:harness`. Review-only verification selects this focused command locally; CI additionally supplies the full baseline.

### Deterministic AI output evaluation

Use `pnpm run eval:ai` for a readable report or `pnpm run eval:ai -- --json` for pure stable JSON. The no-provider evaluator calls only local agent functions: it uses no API key, provider, network request, or model judge. Every case must score at least 85, every tool mean at least 90, and the overall mean at least 90. Contract and safety failures are always hard failures regardless of score. `age-proxy` is a deterministic proxy based on length and word complexity, not a semantic or developmental judgment.

Normal evaluation reads `evals/baselines/ai-output-baseline.json` and blocks every negative delta, even above the absolute thresholds. `pnpm run eval:ai:update-baseline` is the explicit baseline refresh command; CI never runs it. The canonical baseline includes no timestamp, provider, network, or model judge data, so case-set drift stays visible and must be reviewed before refresh.

GitHub Actions uses its native `GITHUB_ACTIONS=true` and absolute `GITHUB_STEP_SUMMARY` values to append an ephemeral changed-only job summary from the existing single evaluation. The section includes status, the full fingerprint, absolute totals, changed case/tool/overall metrics, drift reasons, and the unchanged count; unchanged metrics are not listed individually. It performs no persistent repository write, PR comment, provider or network request, artifact upload, payload/path disclosure, or secret handling. Local and incomplete-environment runs make no summary filesystem operation. The canonical Markdown is bounded to 32 KiB. An active summary error emits only `evaluation: summary error` and exits `3`; evaluation failure `1` and invalid baseline `2` keep precedence until a valid comparison exists.

The CLI does not write by default. `--output <path>` explicitly selects a direct child file in either the canonical repository root or the operating-system temporary directory; nested destinations, lexical escapes, symlinks, hard links, and junctions are rejected. The selected root's `dev`/`ino` identity is rechecked before temporary-file open, after temporary open and write, immediately before rename, and after rename, with temporary/destination identity and link-count checks around installation. An already-authorized malicious local actor racing after the final check is outside the no-secret report threat model. Add `--json` to write the stable JSON report instead of text.

`CODEOWNERS` marks governance, CI, service boundaries, and deployment/data surfaces for `@Jeduardo622`. The offline `requiresHumanReview` field reports the default for callers. Protected reports also give a `soloMaintainerAlternative`. When the owner is the only maintainer, passing required CI and a recorded independent technical review permit an ordinary merge without an additional owner sign-off. All GitHub-required approvals and production authorization gates still apply. See the [release rules](AGENTS.md#protected-releases-with-a-sole-maintainer).

- Authoritative local verification: `pnpm run verify:local` (lint, typecheck, package and root tests, CI-safe provider preflight, and secured-posture smoke; no production secrets required)
- Authoritative recursive test run (packages with a `test` script): `pnpm -r --if-present run test`
- MCP compatibility smoke test (not included in recursive `test`): `pnpm --filter mcp-server run test:compat`
- CI-safe provider preflight config check: `pnpm run smoke:provider-preflight:ci`
- Live provider preflight smoke test (requires real provider secrets and may generate images): `pnpm run smoke:provider-preflight`
- Production MCP story panels smoke test (requires remote MCP URL and may generate images): `pnpm run smoke:production-mcp-story-panels`
- Hosted Railway provider roundtrip smoke test (requires production agent-service auth and may generate images): `pnpm run smoke:railway-provider-roundtrip`
- Root wrapper: `pnpm run test` (runs full recursive package tests when pnpm and workspace dependencies are detectable; otherwise falls back to smoke-only mode)
- If the wrapper prints a smoke-only fallback warning, package Vitest suites were not executed.

### Environment

Copy `.env.example` to `.env` and provide any overrides:

```env
OPENAI_API_KEY=
AGENT_SERVICE_TOKEN=
MCP_PORT=3000
AGENT_PORT=4505
AGENT_BASE_URL=
FALLBACK_WIDGET=0
KIDBOT_LOCAL_DEV=0
KIDBOT_STUB_PROVIDER=0
KIDBOT_TRUST_PROXY=
RATE_LIMIT_STORE=redis
REDIS_URL=redis://localhost:6379
PROVIDER_FAILURE_POLICY=503
PROVIDER_TIMEOUT_MS=120000
PROVIDER_RETRIES=1
KIDBOT_OPENAI_IMAGE_MODEL=gpt-image-2
KIDBOT_IMAGE_STORAGE_MODE=local
KIDBOT_IMAGE_STORAGE_DIR=.kidbot/generated-images
KIDBOT_IMAGE_PUBLIC_BASE_URL=/generated-images
KIDBOT_IMAGE_MAX_BYTES=2500000
KIDBOT_IMAGE_TTL_SECONDS=86400
KIDBOT_SUPABASE_URL=
KIDBOT_SUPABASE_SERVICE_ROLE_KEY=
KIDBOT_SUPABASE_IMAGE_BUCKET=kidbot-images
KIDBOT_SUPABASE_IMAGE_PREFIX=story-panels
PARENT_PROFILE_STORE=disabled
PARENT_AUTH_SECRET=
PARENT_HISTORY_RETENTION_DAYS=30
PARENT_HISTORY_MAX_EVENTS=200
KIDBOT_REMOTE_MCP_URL=
```

`KIDBOT_STUB_PROVIDER=1` is the only way to run the agent service without `OPENAI_API_KEY` outside fallback posture; it exists for posture smokes and must not be set in production. `KIDBOT_TRUST_PROXY` controls whether one reverse-proxy hop is trusted for client IPs in rate limiting; it defaults to on in production (Railway edge) and off elsewhere.

Production secured posture requires a dedicated `AGENT_SERVICE_TOKEN`; do not reuse `OPENAI_API_KEY` as service auth. Generate a high-entropy token with:

```bash
openssl rand -base64 48
```

When `FALLBACK_WIDGET` is not `1` (secured posture), both `agent-service` and `mcp-server` must receive the same `AGENT_SERVICE_TOKEN`. Direct calls to `agent-service` must include both `Authorization: Bearer <AGENT_SERVICE_TOKEN>` and `x-kidbot-startup-posture: secured`. The MCP server sets both automatically for tool calls. Outside `NODE_ENV=test`, secured startup fails if the token is missing or shorter than 32 characters.

For split-service production deploys, set `AGENT_BASE_URL` on MCP to the agent-service origin. If omitted, MCP keeps the local default `http://localhost:${AGENT_PORT}`.

Start self-hosted Redis locally with:

```bash
docker compose -f docker-compose.redis.yml up -d
```

`RATE_LIMIT_STORE=redis` requires `REDIS_URL` and shares route buckets across service replicas. The agent service `/healthz` endpoint reports limiter readiness. `PROVIDER_FAILURE_POLICY=503` makes model-backed failures visible as degraded service responses; set it to `fallback` only when deterministic stub substitution is acceptable.

Provider-backed story panel images default to `KIDBOT_IMAGE_STORAGE_MODE=local`, which writes generated PNGs under `.kidbot/generated-images`, returns `/generated-images/<id>.png` in the existing nullable `imageUrl` field, rejects images larger than `KIDBOT_IMAGE_MAX_BYTES`, and cleans expired assets after `KIDBOT_IMAGE_TTL_SECONDS`. Production requires `KIDBOT_IMAGE_TTL_SECONDS=86400` (24 hours) and fails startup on a conflicting value; development and test may use explicit shorter values. Set `KIDBOT_IMAGE_PUBLIC_BASE_URL` to the public origin/path that serves the agent-service `/generated-images` route when deployed behind a proxy. `KIDBOT_IMAGE_STORAGE_MODE=supabase` uploads generated PNGs to `KIDBOT_SUPABASE_IMAGE_BUCKET` under `KIDBOT_SUPABASE_IMAGE_PREFIX`, returns public Supabase Storage object URLs, and performs best-effort cleanup for expired `exp-...png` objects. In Supabase mode, leave `KIDBOT_IMAGE_PUBLIC_BASE_URL` empty so the service derives `https://<project-ref>.supabase.co/storage/v1/object/public/<bucket>`, or set it to that Supabase public object base explicitly; do not leave it at `/generated-images`. Keep `KIDBOT_SUPABASE_SERVICE_ROLE_KEY` server-only; never expose it to the widget or MCP iframe. `KIDBOT_IMAGE_STORAGE_MODE=data-url` keeps inline `data:image/png;base64,...` URLs for local compatibility but is not preferred for production MCP payload size. Image generation can take longer than short text calls, so `PROVIDER_TIMEOUT_MS=120000` is the documented provider-backed story-panel baseline.

Before deploying, build both services and run the secured posture smoke check:

```bash
pnpm --filter @kidbot/agent-service run build
pnpm --filter @kidbot/mcp-server run build
pnpm run smoke:secured-posture
```

The smoke check starts local built services on ephemeral ports, verifies MCP can call agent-service with the shared token, and verifies unauthenticated, wrong-posture, and wrong-token calls fail.

For CI-safe provider-backed story-panel config coverage, run:

```bash
pnpm run smoke:provider-preflight:ci
```

This non-live check validates the provider preflight helpers, timeout baseline, and expected image URL shape for `local`, `data-url`, and `supabase` storage modes without reading real secrets, calling OpenAI, starting services, or uploading images.

For live provider-backed story-panel readiness, configure real local `.env` values for `OPENAI_API_KEY`, `AGENT_SERVICE_TOKEN`, and the selected image storage mode, then run:

```bash
pnpm run smoke:provider-preflight
```

The live provider preflight first calls OpenAI moderation with a harmless prompt, then starts local agent and MCP services on ephemeral ports, calls `story_panels`, verifies generated `imageUrl` values match the configured storage mode, and fetches the first generated image when the URL is fetchable. Use `pnpm run smoke:provider-preflight -- --moderation-only` for a cheaper key/quota check that does not generate images. The script fails fast if `.env` and `apps/agent-service/.env` contain mismatched provider secrets or if Supabase mode is configured to return local `/generated-images` URLs.

After a Railway production deploy, run the manual `Production Railway Provider Roundtrip Smoke` GitHub Actions workflow. Store `KIDBOT_AGENT_SERVICE_TOKEN` as a protected production environment secret with the deployed agent-service `AGENT_SERVICE_TOKEN` value. The workflow defaults to `https://kidbot-production.up.railway.app`, checks `/healthz`, generates a two-panel story through `/story-panels`, verifies Supabase public image URLs, and fetches the first PNG without logging secrets or full image URLs.

For production MCP connector coverage, run the manual `Production MCP Story Panels Smoke` GitHub Actions workflow. Store `KIDBOT_REMOTE_MCP_URL` as a protected production environment secret with the deployed MCP origin, with or without the `/mcp` suffix. The workflow checks MCP `/healthz`, calls the public MCP `story_panels` tool, verifies two Supabase public image URLs, and fetches the first PNG.

### Parent/Session Safety MVP

The source-backed privacy disclosure is published at [`PRIVACY.md`](PRIVACY.md) and served by the MCP server at `/privacy`. It identifies the OpenAI, Railway, Supabase, and browser speech data paths; the 30-day consented history and 24-hour image expiry target with periodic best-effort cleanup; deletion limitations; and the support contact. Privacy and legal review is required before public launch; this repository does not claim legal certification.

The widget creates a local `sessionId`, uses the non-PII `profileId` value `local-default`, and stores the locked age band in ChatGPT widget state. Parent controls are gated by a 4-digit session PIN; the PIN is session-scoped widget state only and is not an account, authentication factor, persistent parent identity, or server-side access control.

All child-facing tools use the locked widget age band. MCP and agent-service accept optional `sessionId`, `profileId`, and `ageBand` metadata, and default omitted `ageBand` to `7-9` behaviorally. Secured request summaries use keyed pseudonymous session/profile references and never log raw IDs, prompts, tokens, PINs, generated content, or full image URLs; local fallback summaries omit those references. With explicit parent consent and Redis enabled, Kidbot stores parent profiles and metadata-only session history for the configured 30-day retention period.

To enable persistent parent profiles and metadata-only session history, set `PARENT_PROFILE_STORE=redis`, provide the same `REDIS_URL`, and set a high-entropy `PARENT_AUTH_SECRET`. Production requires `PARENT_HISTORY_RETENTION_DAYS=30` and fails startup on a conflicting value; development and test may use explicit shorter values. MCP issues a server-side parent access token after the widget parent PIN flow and stores only an HMAC hash of that token. This token gates saved profile settings and history reads/writes, but it is still not account identity. Saved history excludes prompts, responses, PINs, service tokens, and generated artifacts. MCP `/healthz` reports parent profile store readiness without exposing secrets or history.

Generate the parent auth secret with:

```bash
openssl rand -base64 48
```

Before deploying Redis-backed parent storage, build the services and run the local Redis smoke:

```bash
pnpm --filter @kidbot/agent-service run build
pnpm --filter @kidbot/mcp-server run build
REDIS_URL=redis://localhost:6379 pnpm run smoke:parent-store-redis
```

The local smoke requires real Redis readiness, verifies `PARENT_AUTH_SECRET` fail-fast startup behavior, checks MCP `/healthz` reports `parentProfileStore.mode: "redis"` and `ready: true`, then creates, updates, and reads a disposable parent profile without storing prompts, responses, PINs, service tokens, generated artifacts, or parent access tokens in history.

After deployment, set `KIDBOT_REMOTE_MCP_URL` to the deployed MCP origin, without `/mcp`, and run:

```bash
pnpm run smoke:parent-store-remote
```

The remote smoke uses only the deployed MCP URL. It never reads, sends, or logs `PARENT_AUTH_SECRET`; it proves secret-backed startup indirectly through Redis health plus successful parent profile create/update/history behavior. A degraded child-tool response is acceptable if it is recorded as safe metadata rather than treated as a safety block.

GitHub Actions also includes the manual `Production Parent Store Smoke` workflow. Store `KIDBOT_REMOTE_MCP_URL` as a protected production environment secret before running it.

### Voice Playback Boundary

The widget currently uses browser `speechSynthesis` for local voice playback, with a per-persona rate and pitch preset (`personaVoicePresets` in `apps/web-widget/src/utils/voicePlayback.ts`) and a Stop control. The Voice tab keeps a short on-screen transcript and replays up to the last six turns as `history` on `voice_chat`, which both services moderate together with the new question. Realtime STT/TTS should be integrated behind the widget voice playback boundary so the existing `voice_chat` tool contract and child-safety flow remain unchanged.
Voice input currently uses browser speech recognition where available and writes captured text into the existing prompt box. Future Realtime STT/TTS should replace the internals behind the voice capture/playback utilities, not the `voice_chat` contract.
Browser speech recognition may ask for microphone permission; unsupported browsers continue to use typed input.

### Age Bands in the Widget

The locked age band drives presentation as well as moderation. `apps/web-widget/src/utils/ageBand.ts` maps each band to a type and touch-target scale (`data-age-scale` on the widget root), a simplified-controls flag for 4-6 (no panel count, brush slider, or free-text topic), default panel count and brush size, and band-specific science topics. The parent PIN must be entered twice to be set, five wrong attempts lock parent controls for 60 seconds, and the PIN is session-only. The widget follows the host color scheme through CSS tokens and exposes the activity nav as a real tablist.

### Session Scrapbook

The "My Creations" tab keeps stories, coloring pages (composited PNG data URLs), and finished experiments in React memory for the life of the widget. Nothing in it is written to host widget state or the server; it is capped at 24 items and cleared on reload. Story panels can be continued with `continueFrom` (the last caption) on `story_panels`, and the Coloring Corner ships six built-in starter outlines plus a bucket fill that stops at outline lines.

### Story Panel Artwork Boundary

Story panels are image-generation-ready at the widget boundary: each panel preserves `imagePrompt` and nullable `imageUrl`, renders `imageUrl` when present, and otherwise shows a deterministic accessible placeholder. When `OPENAI_API_KEY` is configured and fallback mode is disabled, the agent service uses `KIDBOT_OPENAI_IMAGE_MODEL` to attach generated image URLs to `imageUrl` behind the existing `story_panels` contract. Local storage mode serves those URLs from `/generated-images` with payload size limits and expiry cleanup.
For multi-instance production deploys, prefer `KIDBOT_IMAGE_STORAGE_MODE=supabase` or another external object store over local filesystem storage.

### Voice Capture Manual QA

Browser speech recognition and microphone permission prompts are controlled by the browser and are not reliably covered by jsdom. Before adding Realtime voice behavior, validate the current browser capture flow manually in Chrome or Edge:

```bash
pnpm install
pnpm run dev
```

Open the Vite widget URL printed by the dev server, usually `http://localhost:5173`, then check:

- A supported browser shows `Start Voice Input`.
- Clicking `Start Voice Input` prompts for microphone permission when permission is unset.
- Allowing permission shows `Listening...`; final speech fills the textarea without clicking `Speak`.
- Denying permission returns to `Start Voice Input` and shows `Microphone access is blocked. You can still type your question.`
- No speech, stopping, or aborted capture returns to idle with `Voice input stopped. You can try again or type your question.`
- Unsupported browsers show disabled `Voice Input Unavailable`.
- Typed input and the explicit `Speak` button still work after any capture error.

### Railway Production Deploy

Railway is the first recommended production host for Kidbot because the repo currently runs long-lived Node/Express services plus Redis.

Create one Railway project with:

- `kidbot-agent-service`: use `apps/agent-service/railway.json` and its Dockerfile from the repository root; equivalent local build: `pnpm run build:production:agent`.
- `kidbot-mcp-server`: use `apps/mcp-server/railway.json` and its Dockerfile from the repository root; equivalent local build: `pnpm run build:production:mcp` (includes the React widget and artifact gate).
- `redis`: Railway Redis service/template.

Set shared Railway env:

```env
NODE_ENV=production
FALLBACK_WIDGET=0
KIDBOT_LOCAL_DEV=0
REDIS_URL=<Railway Redis private URL>
```

Set agent-service env:

```env
PORT=<Railway assigned port>
AGENT_SERVICE_TOKEN=<same high-entropy service token as MCP>
OPENAI_API_KEY=<production OpenAI key>
RATE_LIMIT_STORE=redis
PROVIDER_FAILURE_POLICY=503
PROVIDER_TIMEOUT_MS=120000
KIDBOT_OPENAI_IMAGE_MODEL=gpt-image-2
KIDBOT_IMAGE_STORAGE_MODE=supabase
KIDBOT_IMAGE_STORAGE_DIR=.kidbot/generated-images
KIDBOT_IMAGE_PUBLIC_BASE_URL=https://<project-ref>.supabase.co/storage/v1/object/public/kidbot-images
KIDBOT_IMAGE_MAX_BYTES=2500000
KIDBOT_IMAGE_TTL_SECONDS=86400
KIDBOT_SUPABASE_URL=<Supabase project URL>
KIDBOT_SUPABASE_SERVICE_ROLE_KEY=<server-only Supabase service role key>
KIDBOT_SUPABASE_IMAGE_BUCKET=kidbot-images
KIDBOT_SUPABASE_IMAGE_PREFIX=story-panels
```

Set MCP env:

```env
MCP_PORT=<Railway assigned port>
AGENT_BASE_URL=<agent-service Railway private URL, or public HTTPS URL if private DNS is unavailable>
AGENT_SERVICE_TOKEN=<same high-entropy service token as agent-service>
KIDBOT_WIDGET_DOMAIN=https://<public MCP service domain>
KIDBOT_WIDGET_RESOURCE_DOMAINS=https://<project-ref>.supabase.co
REDIS_URL=<Railway Redis private URL>
MCP_REQUEST_CONTROL_STORE=redis
MCP_CALLER_REQUESTS_PER_MINUTE=60
MCP_NETWORK_REQUESTS_PER_MINUTE=120
MCP_GLOBAL_REQUESTS_PER_MINUTE=600
MCP_CALLER_COST_PER_MINUTE=60
MCP_NETWORK_COST_PER_MINUTE=120
MCP_GLOBAL_COST_PER_MINUTE=600
MCP_CALLER_CONCURRENCY=2
MCP_NETWORK_CONCURRENCY=4
MCP_GLOBAL_CONCURRENCY=8
MCP_AGENT_REQUEST_TIMEOUT_MS=35000
MCP_AGENT_STORY_REQUEST_TIMEOUT_MS=185000
PARENT_PROFILE_STORE=redis
PARENT_AUTH_SECRET=<high-entropy parent secret>
PARENT_HISTORY_RETENTION_DAYS=30
PARENT_HISTORY_MAX_EVENTS=200
```

Widget CSP values must be exact HTTPS origins without paths or wildcards. Use the public MCP service origin for `KIDBOT_WIDGET_DOMAIN`; list any additional widget asset origins in `KIDBOT_WIDGET_RESOURCE_DOMAINS`, separated by commas.

The MCP server reserves caller, server-derived network, and deployment-global request, provider-cost, and concurrency capacity atomically in Redis before each tool call. Story cost includes text/moderation work plus the requested image count, and story image generation is limited to two provider calls at a time. Production fails closed if the Redis control store is unavailable. MCP deadlines cancel the downstream agent request, and agent-service forwards cancellation into OpenAI SDK calls.

Agent total request budgets default to 30 seconds (`AGENT_REQUEST_TIMEOUT_MS`) and 180 seconds for stories (`AGENT_STORY_REQUEST_TIMEOUT_MS`). MCP outer budgets default to 35/185 seconds, and concurrency leases outlive the longest outer budget. These are deadlines, not latency promises. If overriding budgets, keep the MCP values greater than the corresponding agent totals; provider retries and storage share the total budget. See [deployment and rollback checks](docs/deployment-runbook.md).

Only expose the MCP service publicly for ChatGPT and the remote smoke. Keep agent-service private where Railway supports it; if a public agent URL is temporarily needed, `AGENT_SERVICE_TOKEN` and the secured startup posture still protect direct calls. Railway private networking is IPv6-only; set MCP's `AGENT_BASE_URL` to `http://<agent private domain>:<AGENT_PORT>` and confirm `agentService.reachable` on the MCP `/healthz` before removing the agent's public domain.

Optional MCP env:

```env
KIDBOT_MCP_ALLOWED_ORIGINS=https://chatgpt.com,https://chat.openai.com
```

Browser origins allowed to call `/mcp`. In production this defaults to the ChatGPT origins plus `KIDBOT_WIDGET_DOMAIN`, so the endpoint is bounded even when nothing is set; setting it replaces that list. A request with no `Origin` header is a server-to-server MCP client and always passes, so tool calls from ChatGPT are unaffected. An unlisted browser origin is refused with 403 before it can spend admission budget. `/healthz` reports `originPolicy` and `release.commit`.

After each production deploy, run the manual `Production Railway Provider Roundtrip Smoke` workflow before treating provider-backed story panels as healthy. The workflow requires the protected production environment secret `KIDBOT_AGENT_SERVICE_TOKEN` and may generate provider images.

### Production Monitoring

| Workflow | Trigger | What it proves | Cost |
|---|---|---|---|
| `Deploy Verify` | push to main | The services that push could redeploy report the pushed commit, with a production-ready posture | none |
| `Nightly Production Smoke` | daily 09:17 UTC | Release posture, widget artifact, one provider-backed story; opens a `nightly-smoke` issue on failure | 2 images |
| `Provider Output Evaluation` | Mondays 08:40 UTC | Real model output scored with the deterministic rubric | a few completions |

`Deploy Verify` derives which services to hold to the new commit from the committed Railway watch patterns, so a docs-only push does not wait for a rebuild that will never happen. It and the nightly smoke need the `KIDBOT_REMOTE_MCP_URL` production secret. The provider evaluation needs an `OPENAI_API_KEY` production secret.

Checks a workflow cannot make, such as whether the widget actually works in the ChatGPT iframe on a phone, are in the [host validation checklist](docs/chatgpt-host-validation.md).

### Provider-Backed Evaluation

`pnpm run eval:ai` scores the stub renderer, so it proves the response contract and nothing about what a child is told. To measure the model:

```bash
pnpm run eval:ai:record-provider   # needs OPENAI_API_KEY; text only, no images
pnpm run eval:ai:provider          # scores the recording with the same rubric
```

Recordings land in `evals/snapshots/`, which is gitignored: model output is scored, not committed. A snapshot that drifts from the corpus fails loudly rather than silently scoring fewer cases.

### Ngrok (optional)

To expose the MCP server externally for ChatGPT Developer Mode connectors:

```bash
npx ngrok http 3000
```

Use the forwarded HTTPS URL and append `/mcp` when registering the connector endpoint.

### Zero-Install Mode (fallback)

If installs are blocked, you can still preview the widget and flows:

- Open the fallback widget directly:
  - `apps/web-widget/dist/kidbot-fallback.html` in a browser

- Or run the MCP server in fallback mode (if node runs but installs are blocked):
  - set both `FALLBACK_WIDGET=1` and `KIDBOT_LOCAL_DEV=1`, then run `node apps/mcp-server/dist/server.js`
  - (if dist artifacts are unavailable, open /diag statically)

- Health & Diag:
  - `/healthz`  -> shows fallback or dist mode
  - `/diag`     -> links to the fallback widget and fixtures
  - `/privacy`  -> serves the current privacy disclosure

- CLI shims:
  - `export PATH="$PWD/bin:$PATH"` to use the zero-install `eslint` and `tsc` wrappers

When you regain installs, exit fallback:

- Set `FALLBACK_WIDGET=0`, build widget, run `pnpm run dev`.

(If TypeScript can’t run, keep the static HTML route as the primary experience.)

## Repository Layout

- `apps/mcp-server` – Model Context Protocol bridge exposing Kidbot tools.
- `apps/web-widget` – React widget rendered inside ChatGPT Apps SDK.
- `apps/agent-service` – Express service orchestrating kid-safe content agents.
- Contract integrity guardrail: `apps/agent-service/src/__tests__/contractIntegrity.test.ts` verifies schema parity for MCP <-> agent-service and tool-id consistency for widget <-> MCP.

## Next Steps

- Complete the [v1 acceptance contract](docs/v1-acceptance.md), including visual-output review and production proof. Story images and generated SVG coloring outlines already have provider-backed implementations.
- Spoken voice is a design spike, not an implementation: see [the Realtime voice spike](docs/realtime-voice-spike.md) for the shape, the risks, and the exit criteria.
